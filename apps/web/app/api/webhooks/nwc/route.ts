import { createHmac, timingSafeEqual } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getListenerConfig } from '@/lib/listener-config'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  AuthenticationError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import {
  NWC_WEBHOOK_MAX_SKEW_MS,
  NWC_WEBHOOK_SIGNATURE_HEADER,
  NWC_WEBHOOK_SIGNATURE_PREFIX,
  NWC_WEBHOOK_TIMESTAMP_HEADER,
  nwcWebhookPayloadSchema
} from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import { readRawBodyWithLimit } from '@/lib/middleware/request-limits'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { logger } from '@/lib/logger'
import {
  archiveDeadWallet,
  type ArchiveOutcome
} from '@/lib/wallet/archive-dead-wallet'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { captureForwardingReceipt } from '@/lib/remote-wallet-forwarding/service'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { enqueueRemoteWalletNotificationEvent } from '@/lib/remote-wallet-notifications/service'
import { reconcileRemoteWalletNotifications } from '@/lib/remote-wallet-notifications/reconcile'
import { settleFromPaymentReceived } from './payment-received'
import * as cardPayment from './payment-sent/card-payment'
import * as proxyForward from './payment-sent/proxy-forward'
import * as remoteWalletForward from './payment-sent/remote-wallet-forward'
import * as withdrawLink from './payment-sent/withdraw-link'
import { msatsToSats, webhookLogMetadata } from './shared'

/**
 * Internal machine-to-machine webhook from the NWC listener service
 * (apps/listener). Authenticated by a timestamped HMAC over the raw body —
 * NOT NIP-98/JWT — so it deliberately bypasses `validateBody` (which would
 * consume the body a second time and can't see the raw bytes).
 *
 * Idempotent by design: the listener retries deliveries, so replays of an
 * already-processed event must return 200 without re-applying side effects.
 * Not part of the public OpenAPI spec — the contract lives in
 * `packages/shared/src/listener.ts` and docs/services/NWC-LISTENER.md.
 */
export const POST = withErrorHandling(async (request: NextRequest) => {
  const listener = await getListenerConfig()
  // Integration off (settings toggle or nothing configured) — 404 (a
  // QUIET_CLIENT_ERROR) so a misconfigured listener can't flood the activity
  // log, and the endpoint isn't advertised.
  const webhookSecret = listener.webhookSecret ?? listener.secret
  if (!listener.enabled || !webhookSecret) {
    throw new NotFoundError('Not found')
  }

  const signatureHeader = request.headers.get(NWC_WEBHOOK_SIGNATURE_HEADER)
  const timestampHeader = request.headers.get(NWC_WEBHOOK_TIMESTAMP_HEADER)
  if (!signatureHeader || !timestampHeader) {
    throw new AuthenticationError('Missing webhook signature')
  }

  const timestamp = parseInt(timestampHeader, 10)
  if (
    !Number.isFinite(timestamp) ||
    Math.abs(Date.now() - timestamp) > NWC_WEBHOOK_MAX_SKEW_MS
  ) {
    throw new AuthenticationError('Webhook timestamp outside accepted window')
  }

  // Capped read: the signature hasn't been verified yet, so the body must
  // never be buffered unbounded in memory (unauthenticated DoS vector).
  //
  // `large` (1 MB), not `json` (100 KB): `payment.transaction` re-embeds the
  // entire raw NWC transaction on top of the already-flattened fields, and a
  // 413 here is unrecoverable — the listener treats a non-5xx/429 as
  // non-retryable and its sweeper has no attempt cap, so an oversized event
  // never lands and the payment silently never appears. 1 MB still closes the
  // memory-exhaustion vector.
  const raw = await readRawBodyWithLimit(request, 'large')
  const expected = createHmac('sha256', webhookSecret)
    .update(`${timestampHeader}.${raw}`)
    .digest('hex')
  const presented = signatureHeader.startsWith(NWC_WEBHOOK_SIGNATURE_PREFIX)
    ? signatureHeader.slice(NWC_WEBHOOK_SIGNATURE_PREFIX.length)
    : signatureHeader
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(presented.trim().toLowerCase(), 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AuthenticationError('Invalid webhook signature')
  }

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new ValidationError('Invalid JSON body')
  }
  const parsed = nwcWebhookPayloadSchema.safeParse(json)
  if (!parsed.success) {
    throw new ValidationError('Invalid request data', parsed.error.issues)
  }
  const event = parsed.data

  // Payment events only: this is web's own record of the proxy wallet ANSWERING,
  // and the auto-archive rule reads it as a contradiction check. A
  // `wallet_dead` / `listener_error` report proves the listener is alive, not
  // the wallet, and stamping it here would make every archive report refute
  // itself.
  //
  // Written after the response: nothing in this request reads it, and the
  // listener's delivery must not wait on (or fail with) a bookkeeping write.
  if (
    (event.type === 'payment_received' || event.type === 'payment_sent') &&
    event.walletId
  ) {
    const walletId = event.walletId
    after(async () => {
      try {
        await prisma.proxyServiceConfig.updateMany({
          where: { walletId },
          data: { lastListenerSeenAt: new Date() }
        })
      } catch (err) {
        logger.warn({ err, walletId }, 'nwc.listener_seen_stamp_failed')
      }
    })
  }

  const settlementIds: string[] = []
  const forwardingReceiptIds: string[] = []
  const notificationDeliveryIds: string[] = []
  // What web DID with a wallet_dead report. The listener parks the wallet and
  // mutes its warmup errors on the strength of this, so a report web refused
  // must not read as an archive just because the HTTP call succeeded.
  let walletDeadOutcome: ArchiveOutcome | null = null
  switch (event.type) {
    case 'payment_received':
      {
        notificationDeliveryIds.push(
          ...(await enqueueRemoteWalletNotificationEvent({
            walletId: event.walletId,
            action: 'RECEIVED',
            eventKey: event.eventKey,
            payload: event
          }))
        )
        const receiptId = await captureForwardingReceipt(event)
        if (receiptId) forwardingReceiptIds.push(receiptId)
        const id = await settleFromPaymentReceived(event)
        if (id) settlementIds.push(id)
      }
      break
    case 'payment_sent':
      {
        // The four things a wallet's outgoing payment can settle. Their
        // lookups all start now, but each is awaited only at its turn, in the
        // order they used to run: a lookup that fails stops what comes after
        // it and nothing that comes before. The proxy forward, the
        // withdraw-link claim and the card payment are alternatives, in that
        // order.
        const forwardLookup = remoteWalletForward.findAttempt(event)
        const proxyLookup = proxyForward.findAttempt(event)
        const claimLookup = withdrawLink.findClaim(event)
        const cardLookup = cardPayment.findAttempt(event)
        // A rejection nobody gets to await must not be reported as unhandled.
        for (const lookup of [
          forwardLookup,
          proxyLookup,
          claimLookup,
          cardLookup
        ]) {
          lookup.catch(() => {})
        }

        const forwardAttempt = await forwardLookup
        if (forwardAttempt) {
          const receiptId = await remoteWalletForward.settleFromPaymentSent(
            event,
            forwardAttempt
          )
          if (receiptId) forwardingReceiptIds.push(receiptId)
        }

        logActivity.fireAndForget({
          category: 'NWC',
          event: ActivityEvent.NWC_PAYMENT_SENT,
          message: `NWC payment sent (${msatsToSats(event.payment.amountMsats)} sats)`,
          metadata: webhookLogMetadata(event)
        })

        const proxyAttempt = await proxyLookup
        const proxy = proxyAttempt
          ? await proxyForward.settleFromPaymentSent(event, proxyAttempt)
          : null
        if (proxy?.handled) {
          if (proxy.proxyPaymentId) settlementIds.push(proxy.proxyPaymentId)
          break
        }
        const claim = await claimLookup
        // One invoice, tried by a link that let it go and by a card of the
        // same wallet: the proof is the card's. If the link had sent it too,
        // the payment may be the link's own, so the link gets it as well and
        // is not paid again. The card goes first: if either write fails, the
        // next delivery still finds the claim released and does both.
        const cardAttempt = !claim || claim.released ? await cardLookup : null
        const paidByCard = cardPayment.mayHavePaid(cardAttempt)
        if (cardAttempt && (!claim || paidByCard)) {
          await cardPayment.settleFromPaymentSent(event, cardAttempt)
        }
        if (claim && !(paidByCard && claim.notSent)) {
          await withdrawLink.settleFromPaymentSent(event, claim)
        }
      }
      break
    case 'listener_error':
      logActivity.fireAndForget({
        category: 'NWC',
        event: ActivityEvent.NWC_LISTENER_ERROR,
        level: 'WARN',
        message: `NWC listener error: ${event.error.message}`,
        metadata: {
          walletId: event.walletId ?? null,
          code: event.error.code,
          error: event.error.message,
          source: 'nwc_listener'
        }
      })
      break
    case 'wallet_dead':
      walletDeadOutcome = await archiveDeadWallet(event)
      break
  }

  eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
  if (settlementIds.length > 0) {
    after(async () => {
      await reconcileProxyPayments({ ids: settlementIds })
    })
  }
  if (forwardingReceiptIds.length > 0) {
    after(async () => {
      await reconcileRemoteWalletForwarding({ ids: forwardingReceiptIds })
    })
  }
  if (notificationDeliveryIds.length > 0) {
    after(async () => {
      await reconcileRemoteWalletNotifications({ ids: notificationDeliveryIds })
    })
  }

  // Object shape (not a bare boolean) so the planned "web returns Nostr
  // events for the listener to publish" extension isn't a breaking change.
  //
  // Still 200 for a refused wallet_dead report: the delivery itself succeeded
  // and a non-2xx would put the listener's retry machinery (shared with payment
  // webhooks) to work on a decision that will not change. The outcome field is
  // the contract — see `nwcWalletDeadOutcomeSchema`.
  return NextResponse.json({
    received: true,
    ...(walletDeadOutcome ? { walletDeadOutcome } : {}),
    ...(settlementIds.length > 0 ? { settlementIds } : {}),
    ...(forwardingReceiptIds.length > 0 ? { forwardingReceiptIds } : {}),
    ...(notificationDeliveryIds.length > 0 ? { notificationDeliveryIds } : {})
  })
})
