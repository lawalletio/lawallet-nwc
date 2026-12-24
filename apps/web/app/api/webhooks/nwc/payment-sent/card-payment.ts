import { prisma } from '@/lib/prisma'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import {
  NOT_STARTED,
  preimageMatchesPaymentHash,
  succeedCardPaymentAttempt
} from '@/lib/card-payments/lifecycle'
import { reportSettledAfterRejection } from '@/lib/card-payments/late-proof'
import { isPreFlightCode } from '@/lib/wallet/payment-outcome'
import { msatsToSats, type PaymentSentEvent } from '../shared'

/** The card payment this wallet made for this hash, whatever its status. */
export async function findAttempt(event: PaymentSentEvent) {
  return prisma.cardPaymentAttempt.findUnique({
    where: {
      walletId_paymentHash: {
        walletId: event.walletId,
        paymentHash: event.payment.paymentHash.toLowerCase()
      }
    }
  })
}

/**
 * Whether the wallet's proof can be this attempt's when a released link shares
 * the invoice. A rejection rules that out only if its code proves that nothing
 * was sent: any other rejection can still turn out paid.
 */
export function mayHavePaid(
  attempt: Awaited<ReturnType<typeof findAttempt>>
): boolean {
  if (!attempt) return false
  if (attempt.status !== 'REJECTED') return true
  const code = attempt.errorCode ?? undefined
  return code !== NOT_STARTED && !isPreFlightCode(code)
}

/**
 * Marks a card payment SUCCEEDED on a valid preimage, whatever it was before:
 * proof of payment outranks a rejection the wallet reported earlier.
 */
export async function settleFromPaymentSent(
  event: PaymentSentEvent,
  attempt: NonNullable<Awaited<ReturnType<typeof findAttempt>>>
): Promise<void> {
  if (attempt.status === 'SUCCEEDED') return
  const paymentHash = event.payment.paymentHash.toLowerCase()

  // A preimage is cryptographic proof that this exact invoice settled. Some
  // wallets omit it from notifications; those attempts stay UNKNOWN and are
  // resolved by listener journal lookup rather than being guessed successful.
  if (!event.payment.preimage) {
    logger.warn(
      { requestId: attempt.requestId, paymentHash },
      'nwc.payment_sent_missing_preimage'
    )
    return
  }

  if (
    !preimageMatchesPaymentHash(event.payment.preimage, attempt.paymentHash)
  ) {
    // Never resolves the row. A later lookup can still provide valid proof
    // without republishing the payment.
    logger.error(
      { requestId: attempt.requestId, paymentHash },
      'nwc.payment_sent_preimage_mismatch'
    )
    reportError('nwc.payment_sent_preimage_mismatch', 'nwc-webhook')
    return
  }

  // A database error here must reach the listener as a 5xx: it keeps the event
  // and delivers it again. Answering 200 would lose the only proof.
  const transitioned = await succeedCardPaymentAttempt(
    attempt,
    {
      preimage: event.payment.preimage,
      feesPaidSats: msatsToSats(event.payment.feesPaidMsats),
      feesPaidMsats: event.payment.feesPaidMsats ?? 0
    },
    attempt.transport
  )
  if (!transitioned) return
  if (transitioned === 'after_rejection') {
    await reportSettledAfterRejection(attempt, 'nwc_listener')
  }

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
}
