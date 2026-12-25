import { prisma } from '@/lib/prisma'
import { markPaid } from '@/lib/withdraw-links/lifecycle'
import { msatsToSats, type PaymentSentEvent } from '../shared'

/**
 * The withdraw-link claim this wallet dispatched for this hash, found through
 * the hash ledger rather than the link's current claim: proof can arrive after
 * the claim was released, and `markPaid` has to see it either way.
 */
export async function findClaim(event: PaymentSentEvent) {
  if (!event.payment.preimage) return null
  const paymentHash = event.payment.paymentHash.toLowerCase()
  const attempt = await prisma.withdrawLinkAttempt.findUnique({
    where: { paymentHash },
    select: {
      attempt: true,
      notSent: true,
      link: {
        select: { id: true, userId: true, walletId: true, paymentHash: true }
      }
    }
  })
  if (!attempt || attempt.link.walletId !== event.walletId) return null
  return {
    id: attempt.link.id,
    userId: attempt.link.userId,
    paymentHash,
    attempt: attempt.attempt,
    /** The link let go of this claim. */
    released: attempt.link.paymentHash !== paymentHash,
    /** The wallet refused it before it sent anything. */
    notSent: attempt.notSent
  }
}

/**
 * Settles the claim now instead of waiting for the next reconcile. `markPaid`
 * verifies the preimage, moves the PENDING row, and records proof that comes
 * for a claim already released.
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
