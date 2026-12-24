import type { CardPaymentAttempt } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { reportError } from '@/lib/observability/report'

/**
 * A card payment the wallet reported as failed turned out to be paid. The row
 * is SUCCEEDED by now, but whoever took the payment was already told
 * "rejected" and may have charged the cardholder again, so an operator has to
 * see it: an ERROR entry in the activity log (which also logs at error level)
 * and a Sentry event.
 */
export function reportSettledAfterRejection(
  attempt: Pick<
    CardPaymentAttempt,
    | 'requestId'
    | 'cardId'
    | 'walletId'
    | 'paymentHash'
    | 'amountMsats'
    | 'errorCode'
  >,
  source: string
): void {
  const amountSats = Number(attempt.amountMsats) / 1000
  reportError(
    new Error('Card payment settled after it was reported rejected'),
    'card-pay'
  )
  logActivity.fireAndForget({
    category: 'CARD',
    event: ActivityEvent.CARD_PAYMENT,
    level: 'ERROR',
    message: `Card payment of ${amountSats} sats settled after the wallet reported it rejected`,
    metadata: {
      cardId: attempt.cardId,
      requestId: attempt.requestId,
      walletId: attempt.walletId,
      paymentHash: attempt.paymentHash,
      amountSats,
      status: 'success',
      rejectedAs: attempt.errorCode,
      source
    }
  })
}
