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
export type Claimed = Pick<
  WithdrawLink,
  'id' | 'userId' | 'paymentHash' | 'attempt'
>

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
  const { count } = await prisma.withdrawLink.updateMany({
    where: ownAttempt(link),
    data: {
      status: 'PAID',
      paidAt: new Date(),
      preimage: result.preimage.toLowerCase(),
      feesPaidSats: result.feesPaidSats ?? null,
      lastError: null,
      nextReconcileAt: null
    }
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
  }
  return count === 1
}

/**
 * PENDING → ACTIVE when the payment provably did not happen (a pre-flight
 * rejection, or a lookup reporting failure). The link becomes claimable
 * again — or reads as expired if its time ran out meanwhile.
 */
export async function releaseClaim(
  link: Claimed,
  reason: string
): Promise<boolean> {
  if (!link.paymentHash) return false
  const { count } = await prisma.withdrawLink.updateMany({
    where: ownAttempt(link),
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
  }
  return count === 1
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
