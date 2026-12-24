import type { WithdrawLink } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { eventBus } from '@/lib/events/event-bus'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { prisma } from '@/lib/prisma'

/**
 * Every transition out of PENDING is guarded on `status = PENDING` and the
 * claim's own attempt and payment hash, so a late driver result, a
 * reconcile, a webhook and a retry can race freely: whichever lands first
 * wins, the rest no-op, and nothing for one attempt can touch a later one.
 */
type Claimed = Pick<WithdrawLink, 'id' | 'userId' | 'paymentHash' | 'attempt'>

function ownAttempt(link: Claimed) {
  return {
    id: link.id,
    status: 'PENDING' as const,
    attempt: link.attempt,
    paymentHash: link.paymentHash
  }
}

export function notifyOwner(userId: string): void {
  eventBus.emit({
    type: 'withdraw-links:updated',
    timestamp: Date.now(),
    userId
  })
}

/** PENDING → PAID once a preimage proves the payment. False if not applied. */
export async function markPaid(
  link: Claimed,
  result: { preimage: string; feesPaidSats?: number }
): Promise<boolean> {
  if (
    !link.paymentHash ||
    !preimageMatchesPaymentHash(result.preimage, link.paymentHash)
  ) {
    // A wallet claiming success without a valid proof: the money may or may
    // not have left. Stay PENDING; a lookup will tell.
    logger.error({ linkId: link.id }, 'withdraw_link.preimage_mismatch')
    reportError('withdraw_link.preimage_mismatch', 'withdraw-link')
    return false
  }
  const paid = {
    status: 'PAID' as const,
    paidAt: new Date(),
    preimage: result.preimage.toLowerCase(),
    feesPaidSats: result.feesPaidSats ?? null,
    lastError: null,
    nextReconcileAt: null
  }
  const { count } = await prisma.withdrawLink.updateMany({
    where: ownAttempt(link),
    data: paid
  })
  if (count === 1) {
    logger.info({ linkId: link.id }, 'withdraw_link.paid')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAID,
      level: 'INFO',
      userId: link.userId,
      message: 'Withdraw link paid',
      metadata: { linkId: link.id, feesPaidSats: result.feesPaidSats }
    })
    notifyOwner(link.userId)
    return true
  }
  return settleLateProof({ ...link, paymentHash: link.paymentHash }, paid)
}

/**
 * Valid proof for a claim that is not the link's PENDING one. Either it was
 * applied already (a webhook and a lookup carry the same proof), or the claim
 * was released because the wallet reported a failure and then paid anyway.
 *
 * The second case must not be dropped: the money left. The hash's ledger row
 * records the proof first; the claim gate and `releaseClaim` both check the
 * ledger in the statement that takes or frees a link, so from that write on
 * the link cannot be paid or offered again. Then the link itself is settled
 * if nobody claimed it since.
 * If somebody did, that claim's payment is in flight or already made, and
 * nothing here can take it back: it is raised for the operator instead.
 */
async function settleLateProof(
  link: Claimed & { paymentHash: string },
  paid: { preimage: string; paidAt: Date; feesPaidSats: number | null }
): Promise<boolean> {
  const current = await prisma.withdrawLink.findUnique({
    where: { id: link.id },
    select: { status: true, paymentHash: true }
  })
  // Still this claim's row: the proof is already on it, or is being put there.
  if (!current || current.paymentHash === link.paymentHash) return false

  const recorded = await prisma.withdrawLinkAttempt.updateMany({
    where: { paymentHash: link.paymentHash, linkId: link.id, preimage: null },
    data: { preimage: paid.preimage, paidAt: paid.paidAt }
  })
  const { count } = await prisma.withdrawLink.updateMany({
    where: {
      id: link.id,
      status: { in: ['ACTIVE', 'REVOKED'] },
      paymentHash: null
    },
    data: { ...paid, paymentHash: link.paymentHash }
  })
  const metadata = { linkId: link.id, paymentHash: link.paymentHash }
  if (count === 1) {
    logger.warn(metadata, 'withdraw_link.paid_after_release')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAID,
      level: 'WARN',
      userId: link.userId,
      message:
        'Withdraw link paid: the wallet settled a payment it had reported as failed',
      metadata: { ...metadata, paidAfterRelease: true }
    })
    notifyOwner(link.userId)
    return true
  }
  // Only the delivery that recorded the proof raises it.
  if (recorded.count === 1) {
    logger.error(
      { ...metadata, linkStatus: current.status },
      'withdraw_link.paid_after_reclaim'
    )
    reportError('withdraw_link.paid_after_reclaim', 'withdraw-link')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAID,
      level: 'ERROR',
      userId: link.userId,
      message:
        current.status === 'PAID'
          ? 'Withdraw link paid twice: a payment reported as failed settled after the link was claimed and paid again'
          : 'Withdraw link may be paid twice: a payment reported as failed settled while a second claim is in flight',
      metadata: { ...metadata, linkStatus: current.status }
    })
    notifyOwner(link.userId)
  }
  return false
}

/**
 * PENDING → ACTIVE when the payment provably did not happen (a pre-flight
 * rejection, or a lookup reporting failure). The link becomes claimable
 * again — or reads as expired if its time ran out meanwhile.
 *
 * Unless an earlier claim of the same link is known to have been paid after
 * all (`settleLateProof`): then this claim failing means the link was paid
 * exactly once, by that one, and it is settled instead of freed.
 */
export async function releaseClaim(
  link: Claimed,
  reason: string
): Promise<boolean> {
  if (!link.paymentHash) return false
  const { count } = await prisma.withdrawLink.updateMany({
    where: {
      ...ownAttempt(link),
      attempts: { none: { preimage: { not: null } } }
    },
    data: {
      status: 'ACTIVE',
      paymentHash: null,
      bolt11: null,
      claimedAt: null,
      lastError: reason,
      nextReconcileAt: null
    }
  })
  if (count === 1) {
    logger.warn({ linkId: link.id, reason }, 'withdraw_link.claim_released')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAYMENT_FAILED,
      level: 'WARN',
      userId: link.userId,
      message: `Withdraw link payment failed (${reason}); the link is claimable again`,
      metadata: { linkId: link.id, reason }
    })
    notifyOwner(link.userId)
    return true
  }

  // Not released: usually another path got there first. The other reason is
  // the guard above.
  const earlier = await prisma.withdrawLinkAttempt.findFirst({
    where: { linkId: link.id, preimage: { not: null } },
    select: { paymentHash: true, preimage: true, paidAt: true }
  })
  if (!earlier) return false
  const settled = await prisma.withdrawLink.updateMany({
    where: ownAttempt(link),
    data: {
      status: 'PAID',
      paymentHash: earlier.paymentHash,
      preimage: earlier.preimage,
      paidAt: earlier.paidAt,
      bolt11: null,
      lastError: null,
      nextReconcileAt: null
    }
  })
  if (settled.count === 1) {
    logger.warn(
      { linkId: link.id, paymentHash: earlier.paymentHash, reason },
      'withdraw_link.settled_by_earlier_claim'
    )
    notifyOwner(link.userId)
  }
  return false
}

/** Records why a PENDING claim's outcome is still open, for the owner. */
export async function noteUnresolved(
  link: Claimed,
  reason: string
): Promise<void> {
  if (!link.paymentHash) return
  await prisma.withdrawLink
    .updateMany({
      where: ownAttempt(link),
      data: { lastError: reason }
    })
    .catch(err =>
      logger.error({ err, linkId: link.id }, 'withdraw_link.note_failed')
    )
}
