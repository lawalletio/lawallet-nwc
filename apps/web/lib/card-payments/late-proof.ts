import type { CardPaymentAttempt } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { reportError } from '@/lib/observability/report'
import { prisma } from '@/lib/prisma'

/**
 * A card payment recorded as rejected turned out to be paid. The row is
 * SUCCEEDED by now, but the terminal was told "rejected", so an operator has to
 * see it: an ERROR entry in the activity log (which also logs at error level)
 * and a Sentry event.
 */
export async function reportSettledAfterRejection(
  attempt: Pick<
    CardPaymentAttempt,
    'id' | 'requestId' | 'cardId' | 'walletId' | 'paymentHash' | 'amountMsats'
  >,
  source: string
): Promise<void> {
  const amountSats = Number(attempt.amountMsats) / 1000
  reportError(
    new Error('Card payment settled after it was reported rejected'),
    'card-pay'
  )
  // The caller's copy may be older than the rejection. The payment is already
  // settled, so a failed read only costs the detail.
  const row = await prisma.cardPaymentAttempt
    .findUnique({ where: { id: attempt.id }, select: { errorCode: true } })
    .catch(() => null)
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
      rejectedAs: row?.errorCode ?? null,
      source
    }
  })
}
