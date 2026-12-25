import type { Prisma, WithdrawLink } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { eventBus } from '@/lib/events/event-bus'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { prisma } from '@/lib/prisma'
import { isPreFlightCode } from '@/lib/wallet/payment-outcome'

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

/**
 * Takes the link's row lock. A decision that reads the hash ledger and then
 * writes the link needs it first: without it, a proof and a release running
 * at the same time each decide on what the other has not committed yet.
 */
async function lockLink(
  tx: Prisma.TransactionClient,
  id: string
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE "id" = ${id} FOR UPDATE`
}

/** `lastError` of a claim whose wallet has reported the payment as failed. */
export const WALLET_REPORTS_FAILED = 'WALLET_REPORTS_FAILED'

/** `lastError` of a claim the server refused itself, before it sent anything. */
export const GATE_TIMEOUT = 'GATE_TIMEOUT'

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
  const applied = await prisma.$transaction(async tx => {
    const { count } = await tx.withdrawLink.updateMany({
      where: ownAttempt(link),
      data: paid
    })
    if (count === 0) return null
    // Proof of an earlier claim that came while this one was in flight.
    const earlier = await tx.withdrawLinkAttempt.findFirst({
      where: { linkId: link.id, preimage: { not: null } },
      select: {
        paymentHash: true,
        link: { select: { amountSats: true } }
      }
    })
    return { earlier }
  })
  if (applied) {
    logger.info({ linkId: link.id }, 'withdraw_link.paid')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAID,
      level: 'INFO',
      userId: link.userId,
      message: 'Withdraw link paid',
      metadata: { linkId: link.id, feesPaidSats: result.feesPaidSats }
    })
    if (applied.earlier) {
      raisePaidAgain(link, {
        paymentHash: applied.earlier.paymentHash,
        amountSats: applied.earlier.link.amountSats,
        linkStatus: 'PAID'
      })
    }
    notifyOwner(link.userId)
    return true
  }
  return settleLateProof({ ...link, paymentHash: link.paymentHash }, paid)
}

/** Two claims of one link were paid, or are about to be. */
function raisePaidAgain(
  link: Pick<Claimed, 'id' | 'userId'>,
  /** The claim that had been released: its hash, and what it cost. */
  released: { paymentHash: string; amountSats: number; linkStatus: string }
): void {
  const metadata = { linkId: link.id, ...released }
  logger.error(metadata, 'withdraw_link.paid_after_reclaim')
  reportError('withdraw_link.paid_after_reclaim', 'withdraw-link')
  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.WITHDRAW_LINK_PAID,
    level: 'ERROR',
    userId: link.userId,
    message:
      released.linkStatus === 'PAID'
        ? `Withdraw link paid twice: ${released.amountSats} sats went out again for a payment that had been reported as failed`
        : `Withdraw link may be paid twice: ${released.amountSats} sats reported as failed did go out while a second claim is in flight`,
    metadata
  })
}

/**
 * Valid proof for a claim that is not the link's PENDING one. Either it was
 * applied already (a webhook and a lookup carry the same proof), or the claim
 * was released because the wallet reported a failure and then paid anyway.
 *
 * The second case must not be dropped: the money left. The proof goes on the
 * hash's ledger row and, if nobody claimed the link since, on the link too.
 * If somebody did, that claim's payment is in flight or already made, and
 * nothing here can take it back: it is raised for the operator instead.
 *
 * Both writes are one transaction, so a delivery that fails halfway leaves
 * nothing behind and the next one raises it. Under the link's lock a claim
 * and a release are either finished, and seen here, or wait and see the proof.
 */
async function settleLateProof(
  link: Claimed & { paymentHash: string },
  paid: { preimage: string; paidAt: Date; feesPaidSats: number | null }
): Promise<boolean> {
  const late = await prisma.$transaction(async tx => {
    await lockLink(tx, link.id)
    const current = await tx.withdrawLink.findUnique({
      where: { id: link.id },
      select: { status: true, paymentHash: true, amountSats: true }
    })
    // Still this claim's row: the proof is already on it.
    if (!current || current.paymentHash === link.paymentHash) return null

    const recorded = await tx.withdrawLinkAttempt.updateMany({
      where: {
        paymentHash: link.paymentHash,
        linkId: link.id,
        preimage: null
      },
      data: { preimage: paid.preimage, paidAt: paid.paidAt }
    })
    const settled = await tx.withdrawLink.updateMany({
      where: {
        id: link.id,
        status: { in: ['ACTIVE', 'REVOKED'] },
        paymentHash: null
      },
      data: { ...paid, paymentHash: link.paymentHash }
    })
    return {
      current,
      recorded: recorded.count === 1,
      settled: settled.count === 1
    }
  })
  if (!late) return false
  const metadata = {
    linkId: link.id,
    paymentHash: link.paymentHash,
    amountSats: late.current.amountSats
  }
  if (late.settled) {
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
  if (late.recorded) {
    raisePaidAgain(link, {
      paymentHash: link.paymentHash,
      amountSats: late.current.amountSats,
      linkStatus: late.current.status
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
 * exactly once, by that one, and it is settled instead of freed. The link's
 * lock makes a proof that is being recorded right now count.
 *
 * `lookupMark`: the `nextReconcileAt` that the lookup behind this release put
 * on the row. A later lookup replaces it, and then its answer counts, not this
 * one. `onlyIfNoted`: the release rests on this `lastError`. Both must still be
 * on the row when the release is written.
 */
export async function releaseClaim(
  link: Claimed,
  reason: string,
  { lookupMark, onlyIfNoted }: { lookupMark?: Date; onlyIfNoted?: string } = {}
): Promise<boolean> {
  if (!link.paymentHash) return false
  const claim = {
    ...ownAttempt(link),
    ...(lookupMark ? { nextReconcileAt: lookupMark } : {}),
    ...(onlyIfNoted ? { lastError: onlyIfNoted } : {})
  }
  const outcome = await prisma.$transaction(async tx => {
    await lockLink(tx, link.id)
    const released = await tx.withdrawLink.updateMany({
      where: {
        ...claim,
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
    if (released.count === 1) {
      if (reason === GATE_TIMEOUT || isPreFlightCode(reason)) {
        await tx.withdrawLinkAttempt.updateMany({
          where: { paymentHash: link.paymentHash!, linkId: link.id },
          data: { notSent: true }
        })
      }
      const { expiresAt, revokedAt } = await tx.withdrawLink.findUniqueOrThrow({
        where: { id: link.id },
        select: { expiresAt: true, revokedAt: true }
      })
      if (revokedAt) return 'stays closed'
      return expiresAt <= new Date()
        ? 'has expired meanwhile'
        : 'is claimable again'
    }

    // Usually another path got there first. The other reason is the guard.
    const earlier = await tx.withdrawLinkAttempt.findFirst({
      where: { linkId: link.id, preimage: { not: null } },
      select: { paymentHash: true, preimage: true, paidAt: true }
    })
    if (!earlier) return null
    const settled = await tx.withdrawLink.updateMany({
      where: claim,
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
    return settled.count === 1 ? earlier : null
  })
  if (typeof outcome === 'string') {
    logger.warn({ linkId: link.id, reason }, 'withdraw_link.claim_released')
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.WITHDRAW_LINK_PAYMENT_FAILED,
      level: 'WARN',
      userId: link.userId,
      message: `Withdraw link payment failed (${reason}); the link ${outcome}`,
      metadata: { linkId: link.id, reason }
    })
    notifyOwner(link.userId)
    return true
  }
  if (outcome) {
    logger.warn(
      { linkId: link.id, paymentHash: outcome.paymentHash, reason },
      'withdraw_link.settled_by_earlier_claim'
    )
    notifyOwner(link.userId)
  }
  return false
}

/**
 * Records why a PENDING claim's outcome is still open, for the owner.
 *
 * `WALLET_REPORTS_FAILED` is more than a label: a release may need it later,
 * when the wallet no longer repeats it. So it carries the mark of the lookup
 * that saw it (see `releaseClaim`), and the other reasons name what they may
 * replace.
 */
export async function noteUnresolved(
  link: Claimed,
  note:
    | { reason: typeof WALLET_REPORTS_FAILED; lookupMark: Date }
    | { reason: string; replaces: string | null }
): Promise<void> {
  if (!link.paymentHash) return
  await prisma.withdrawLink
    .updateMany({
      where: {
        ...ownAttempt(link),
        ...('replaces' in note
          ? { lastError: note.replaces }
          : { nextReconcileAt: note.lookupMark })
      },
      data: { lastError: note.reason }
    })
    .catch(err =>
      logger.error({ err, linkId: link.id }, 'withdraw_link.note_failed')
    )
}
