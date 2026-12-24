import { createHmac, timingSafeEqual } from 'crypto'
import { markPaid as markWithdrawLinkPaid } from '@/lib/withdraw-links/lifecycle'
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
  nwcWebhookPayloadSchema,
  type NwcWebhookPayload
} from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import { readRawBodyWithLimit } from '@/lib/middleware/request-limits'
import {
  ActivityEvent,
  invoiceLogMetadata,
  logActivity
} from '@/lib/activity-log'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import {
  archiveDeadWallet,
  type ArchiveOutcome
} from '@/lib/wallet/archive-dead-wallet'
import {
  preimageMatchesPaymentHash,
  succeedCardPaymentAttempt
} from '@/lib/card-payments/lifecycle'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import {
  captureForwardingReceipt,
  emitForwardingUpdated
} from '@/lib/remote-wallet-forwarding/service'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { publishInvoiceZapReceipt } from '@/lib/nostr/zap-receipts'
import { enqueueRemoteWalletNotificationEvent } from '@/lib/remote-wallet-notifications/service'
import { reconcileRemoteWalletNotifications } from '@/lib/remote-wallet-notifications/reconcile'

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
  if (
    (event.type === 'payment_received' || event.type === 'payment_sent') &&
    event.walletId
  ) {
    await prisma.proxyServiceConfig.updateMany({
      where: { walletId: event.walletId },
      data: { lastListenerSeenAt: new Date() }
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
        const id = await handlePaymentReceived(event)
        if (id) settlementIds.push(id)
      }
      break
    case 'payment_sent':
      {
        const receiptId = await handleRemoteWalletForwardPaymentSent(event)
        if (receiptId) forwardingReceiptIds.push(receiptId)
        const id = await handlePaymentSent(event)
        if (id) settlementIds.push(id)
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

type PaymentEvent = Extract<NwcWebhookPayload, { type: 'payment_received' }>
type PaymentSentEvent = Extract<NwcWebhookPayload, { type: 'payment_sent' }>

async function handleRemoteWalletForwardPaymentSent(
  event: PaymentSentEvent
): Promise<string | null> {
  if (!event.payment.preimage) return null
  const paymentHash = event.payment.paymentHash.toLowerCase()
  const attempt = await prisma.remoteWalletForwardAttempt.findFirst({
    where: {
      paymentHash,
      status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] },
      leg: { receipt: { walletId: event.walletId } }
    },
    include: { leg: { select: { receiptId: true } } },
    orderBy: { createdAt: 'desc' }
  })
  if (!attempt) return null
  if (!preimageMatchesPaymentHash(event.payment.preimage, paymentHash)) {
    logger.error(
      { paymentHash, attemptId: attempt.id, walletId: event.walletId },
      'nwc.remote_wallet_forward_preimage_mismatch'
    )
    reportError('nwc.remote_wallet_forward_preimage_mismatch', 'nwc-webhook')
    return null
  }
  const transitioned = await prisma.$transaction(async tx => {
    const updated = await tx.remoteWalletForwardAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: {
        status: 'SUCCEEDED',
        preimage: event.payment.preimage!.toLowerCase(),
        routingFeeMsats: BigInt(event.payment.feesPaidMsats ?? 0),
        errorCode: null,
        errorMessage: null,
        resolvedAt: new Date()
      }
    })
    if (updated.count === 0) return false
    await tx.remoteWalletForwardReceipt.update({
      where: { id: attempt.leg.receiptId },
      data: { nextRetryAt: new Date(), lastError: null }
    })
    return true
  })
  if (transitioned) emitForwardingUpdated()
  return transitioned ? attempt.leg.receiptId : null
}

async function handlePaymentSent(
  event: PaymentSentEvent
): Promise<string | null> {
  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.NWC_PAYMENT_SENT,
    message: `NWC payment sent (${msatsToSats(event.payment.amountMsats)} sats)`,
    metadata: webhookLogMetadata(event)
  })

  const paymentHash = event.payment.paymentHash.toLowerCase()
  const proxyAttempt = await prisma.proxyForwardAttempt.findFirst({
    where: {
      paymentHash,
      status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
    },
    include: { proxyPayment: { select: { id: true } } },
    orderBy: { createdAt: 'desc' }
  })
  if (proxyAttempt && event.payment.preimage) {
    const proxyPreimage = event.payment.preimage
    const proxyConfig = await prisma.proxyServiceConfig.findUnique({
      where: { id: 'default' },
      select: { walletId: true }
    })
    if (
      proxyConfig?.walletId === event.walletId &&
      preimageMatchesPaymentHash(proxyPreimage, proxyAttempt.paymentHash)
    ) {
      const transitioned = await prisma.$transaction(async tx => {
        // Payment row before its attempt, the order the owner's destination
        // change locks them in. Taking the attempt first lets the two wait
        // on each other until Postgres aborts one.
        await tx.$queryRaw`
          SELECT 1 FROM "ProxyPayment"
           WHERE "id" = ${proxyAttempt.proxyPayment.id} FOR UPDATE
        `
        const result = await tx.proxyForwardAttempt.updateMany({
          where: {
            id: proxyAttempt.id,
            status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
          },
          data: {
            status: 'SUCCEEDED',
            preimage: proxyPreimage.toLowerCase(),
            routingFeeMsats: BigInt(event.payment.feesPaidMsats ?? 0),
            resolvedAt: new Date(),
            errorCode: null,
            errorMessage: null
          }
        })
        if (result.count === 0) return false
        await tx.proxyPayment.updateMany({
          where: {
            id: proxyAttempt.proxyPayment.id,
            status: { notIn: ['COMPLETED', 'EXPIRED'] }
          },
          data: {
            status: 'FORWARDING',
            nextRetryAt: new Date()
          }
        })
        return true
      })
      return transitioned ? proxyAttempt.proxyPayment.id : null
    }
    logger.error(
      { paymentHash, attemptId: proxyAttempt.id },
      'nwc.proxy_payment_sent_preimage_mismatch'
    )
    reportError('nwc.proxy_payment_sent_preimage_mismatch', 'nwc-webhook')
  }

  // A withdraw-link claim paid from this wallet: settle it now instead of
  // waiting for the next reconcile. markPaid verifies the preimage and only
  // moves a PENDING row.
  if (event.payment.preimage) {
    const link = await prisma.withdrawLink.findFirst({
      where: { walletId: event.walletId, paymentHash, status: 'PENDING' },
      select: { id: true, userId: true, paymentHash: true, attempt: true }
    })
    if (link) {
      await markWithdrawLinkPaid(link, {
        preimage: event.payment.preimage,
        feesPaidSats: msatsToSats(event.payment.feesPaidMsats)
      })
      return null
    }
  }

  const attempt = await prisma.cardPaymentAttempt.findUnique({
    where: {
      walletId_paymentHash: { walletId: event.walletId, paymentHash }
    }
  })
  if (
    !attempt ||
    (attempt.status !== 'PENDING' && attempt.status !== 'UNKNOWN')
  ) {
    return null
  }

  // A preimage is cryptographic proof that this exact invoice settled. Some
  // wallets omit it from notifications; those attempts stay UNKNOWN and are
  // resolved by listener journal lookup rather than being guessed successful.
  if (!event.payment.preimage) {
    logger.warn(
      { requestId: attempt.requestId, paymentHash },
      'nwc.payment_sent_missing_preimage'
    )
    return null
  }

  try {
    const transitioned = await succeedCardPaymentAttempt(
      attempt,
      {
        preimage: event.payment.preimage,
        feesPaidSats: msatsToSats(event.payment.feesPaidMsats),
        feesPaidMsats: event.payment.feesPaidMsats ?? 0
      },
      attempt.transport
    )
    if (!transitioned) return null

    logger.info(
      { requestId: attempt.requestId, paymentHash, walletId: event.walletId },
      'nwc.webhook_card_payment_succeeded'
    )
    eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })
    logActivity.fireAndForget({
      category: 'CARD',
      event: ActivityEvent.CARD_PAYMENT,
      message: `Card payment of ${Number(attempt.amountMsats) / 1000} sats`,
      metadata: {
        cardId: attempt.cardId,
        requestId: attempt.requestId,
        walletId: attempt.walletId,
        amountMsats: Number(attempt.amountMsats),
        amountSats: Number(attempt.amountMsats) / 1000,
        status: 'success',
        transport: attempt.transport,
        bolt11: attempt.bolt11,
        paymentHash,
        source: 'nwc_listener'
      }
    })
  } catch (error) {
    // Invalid/mismatched preimages never resolve the row. A later lookup can
    // still provide valid proof without republishing the payment.
    logger.error(
      { err: error, requestId: attempt.requestId, paymentHash },
      'nwc.payment_sent_preimage_mismatch'
    )
    reportError(error, 'nwc-webhook')
  }
  return null
}

async function handlePaymentReceived(
  event: PaymentEvent
): Promise<string | null> {
  const paymentHash = event.payment.paymentHash.toLowerCase()

  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.NWC_PAYMENT_RECEIVED,
    message: `NWC payment received (${msatsToSats(event.payment.amountMsats)} sats)`,
    metadata: webhookLogMetadata(event)
  })

  const invoice = await prisma.invoice.findUnique({
    where: { paymentHash },
    include: { proxyPayment: true }
  })
  // Unknown hash (not one of our minted invoices) or already settled —
  // nothing to apply, still 200 so listener retries are no-ops.
  if (!invoice) return null
  const paidAt = event.payment.settledAt
    ? new Date(event.payment.settledAt * 1000)
    : new Date()
  const preimage = event.payment.preimage ?? null

  // The reporting wallet can be the address owner's own NWC service, so a
  // notification only proves payment when it carries the preimage of this
  // hash. Without it the invoice stays PENDING; the LUD-21 verify poll or the
  // settlement sweep (which apply the same rule) can still settle it later.
  if (!preimage || !preimageMatchesPaymentHash(preimage, paymentHash)) {
    logger.warn(
      { paymentHash, walletId: event.walletId, hasPreimage: !!preimage },
      'nwc.payment_received_unproven_preimage'
    )
    if (invoice.proxyPayment && preimage) {
      reportError('nwc.proxy_payment_received_preimage_mismatch', 'nwc-webhook')
    }
    return null
  }

  // New LUD-16 rows retain the issuing RemoteWallet. A listener event from a
  // different wallet must never settle it or publish its zap receipt; legacy
  // invoices without this link keep their established compatibility path.
  if (
    !invoice.proxyPayment &&
    invoice.remoteWalletId &&
    invoice.remoteWalletId !== event.walletId
  ) {
    logger.warn(
      {
        paymentHash,
        invoiceWalletId: invoice.remoteWalletId,
        eventWalletId: event.walletId
      },
      'nwc.webhook_invoice_wallet_mismatch'
    )
    return null
  }

  if (invoice.proxyPayment) {
    const proxyPayment = invoice.proxyPayment
    const proxyConfig = await prisma.proxyServiceConfig.findUnique({
      where: { id: 'default' },
      select: { walletId: true }
    })
    if (!proxyConfig || proxyConfig.walletId !== event.walletId) return null
    if (
      event.payment.amountMsats !== undefined &&
      BigInt(event.payment.amountMsats) !== proxyPayment.grossAmountMsats
    ) {
      logger.error(
        { paymentHash, walletId: event.walletId },
        'nwc.proxy_payment_received_amount_mismatch'
      )
      reportError('nwc.proxy_payment_received_amount_mismatch', 'nwc-webhook')
      return null
    }
    if (invoice.status === 'PAID') {
      return proxyPayment.status !== 'COMPLETED' &&
        proxyPayment.status !== 'EXPIRED'
        ? proxyPayment.id
        : null
    }
    const transitioned = await prisma.$transaction(async tx => {
      const source = await tx.invoice.updateMany({
        where: { id: invoice.id, status: 'PENDING' },
        data: { status: 'PAID', preimage, paidAt }
      })
      if (source.count === 0) return false
      await tx.proxyPayment.update({
        where: { id: proxyPayment.id },
        data: {
          sourcePaidAt: paidAt,
          sourcePreimage: preimage,
          nextRetryAt: new Date(),
          lastError: null
        }
      })
      await tx.proxyPayment.updateMany({
        where: {
          id: proxyPayment.id,
          status: { in: ['PENDING_INBOUND', 'BLOCKED'] }
        },
        data: { status: 'READY_TO_FORWARD' }
      })
      return true
    })
    if (!transitioned) return proxyPayment.id
  } else {
    if (invoice.status === 'PAID') return null
    await prisma.invoice.update({
      where: { paymentHash },
      data: { status: 'PAID', preimage, paidAt }
    })
  }

  logger.info(
    { paymentHash, walletId: event.walletId },
    'nwc.webhook_invoice_paid'
  )
  eventBus.emit({ type: 'invoices:updated', timestamp: Date.now() })
  if (!invoice.proxyPayment && invoice.zapRequest) {
    // The listener is the authoritative receive signal for NIP-57. This work
    // is deliberately detached from the HMAC response; retries use a durable
    // invoice lease and never block acknowledgement of the payment event.
    after(() => publishInvoiceZapReceipt(invoice.id))
  }
  logActivity.fireAndForget({
    category: 'INVOICE',
    event: ActivityEvent.INVOICE_PAID,
    message: `Invoice paid via NWC listener (${invoice.amountSats} sats)`,
    userId: invoice.userId,
    metadata: {
      ...invoiceLogMetadata({ ...invoice, status: 'PAID', preimage, paidAt }),
      // Which NWC connection (RemoteWallet.id) reported the payment, and
      // whether it arrived via downtime catch-up rather than the live stream.
      remoteWalletId: event.walletId,
      recovered: event.recovered ?? false,
      source: 'nwc_listener'
    }
  })
  return invoice.proxyPayment?.id ?? null
}

function webhookLogMetadata(
  event: Extract<NwcWebhookPayload, { payment: unknown }>
) {
  return {
    // RemoteWallet.id of the NWC connection that reported the payment.
    remoteWalletId: event.walletId,
    eventKey: event.eventKey,
    paymentHash: event.payment.paymentHash,
    amountMsats: event.payment.amountMsats ?? null,
    feesPaidMsats: event.payment.feesPaidMsats ?? null,
    settledAt: event.payment.settledAt ?? null,
    recovered: event.recovered ?? false,
    source: 'nwc_listener'
  }
}

function msatsToSats(msats: number | undefined): number {
  return Math.floor((msats ?? 0) / 1000)
}
