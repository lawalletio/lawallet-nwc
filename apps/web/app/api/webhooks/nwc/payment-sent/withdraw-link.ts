import { prisma } from '@/lib/prisma'
import { markPaid } from '@/lib/withdraw-links/lifecycle'
import { msatsToSats, type PaymentSentEvent } from '../shared'

/** The withdraw-link claim in flight from this wallet for this hash. */
export async function findClaim(event: PaymentSentEvent) {
  if (!event.payment.preimage) return null
  return prisma.withdrawLink.findFirst({
    where: {
      walletId: event.walletId,
      paymentHash: event.payment.paymentHash.toLowerCase(),
      status: 'PENDING'
    },
    select: { id: true, userId: true, paymentHash: true, attempt: true }
  })
}

/**
 * Settles the claim now instead of waiting for the next reconcile. `markPaid`
 * verifies the preimage and only moves a PENDING row.
 */
export async function settleFromPaymentSent(
  event: PaymentSentEvent,
  link: NonNullable<Awaited<ReturnType<typeof findClaim>>>
): Promise<void> {
  await markPaid(link, {
    preimage: event.payment.preimage!,
    feesPaidSats: msatsToSats(event.payment.feesPaidMsats)
  })
}
