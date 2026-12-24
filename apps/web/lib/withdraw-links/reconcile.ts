import type { WithdrawLink } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { TIMED_OUT, waitAtMost } from '@/lib/wallet/payment-outcome'
import { markPaid, releaseClaim } from './lifecycle'
import { loadSourceWallet } from './source-wallet'

/** Gap between lookups of one claim, so a polling page can't hammer a wallet. */
export const RECONCILE_INTERVAL_MS = 15_000
/**
 * Wait before the first lookup: the claim request may still be waiting on the
 * driver, which records its own result.
 */
export const RECONCILE_AFTER_MS = 25_000
const LOOKUP_WAIT_MS = 5_000
const MAX_PER_LIST = 5
/** Claims one sweep looks up, and how many of those lookups run at once. */
const SWEEP_BATCH = 20
const SWEEP_CONCURRENCY = 5

/**
 * Asks the paying wallet, read-only, what became of a PENDING claim and
 * records a definitive answer. Never dispatches a payment, so it is safe to
 * call from any read path. Settlement is final even after expiry.
 */
export async function reconcileWithdrawLink(
  link: WithdrawLink
): Promise<WithdrawLink> {
  if (link.status !== 'PENDING' || !link.paymentHash) return link
  const now = new Date()
  try {
    // Throttle marker, claimed atomically: one lookup per interval per link,
    // however many pages poll.
    const { count } = await prisma.withdrawLink.updateMany({
      where: {
        id: link.id,
        status: 'PENDING',
        attempt: link.attempt,
        paymentHash: link.paymentHash,
        OR: [{ nextReconcileAt: null }, { nextReconcileAt: { lte: now } }]
      },
      data: {
        nextReconcileAt: new Date(now.getTime() + RECONCILE_INTERVAL_MS)
      }
    })
    if (count === 0) return link

    const source = await loadSourceWallet(link.walletId, {
      requireSend: false
    })
    if (!source) return link
    const found = await waitAtMost(
      source.driver.lookupPayment(source.config, {
        paymentHash: link.paymentHash
      }),
      LOOKUP_WAIT_MS
    )
    if (found === TIMED_OUT || found.state === 'pending') return link
    if (found.state === 'settled' && found.preimage) {
      await markPaid(link, {
        preimage: found.preimage,
        feesPaidSats: found.feesPaidSats
      })
    } else if (found.state === 'failed') {
      await releaseClaim(link, 'PAYMENT_FAILED')
    }
  } catch (err) {
    logger.warn({ err, linkId: link.id }, 'withdraw_link.reconcile_failed')
    return link
  }
  return (
    (await prisma.withdrawLink.findUnique({ where: { id: link.id } })) ?? link
  )
}

/** Reconciles the PENDING rows of a list (bounded), returning the list fresh. */
export async function reconcilePending(
  links: WithdrawLink[]
): Promise<WithdrawLink[]> {
  const pending = links
    .filter(l => l.status === 'PENDING')
    .slice(0, MAX_PER_LIST)
  if (pending.length === 0) return links
  const fresh = new Map(
    (await Promise.all(pending.map(reconcileWithdrawLink))).map(l => [l.id, l])
  )
  return links.map(l => fresh.get(l.id) ?? l)
}

/**
 * Looks up the PENDING claims whose next lookup is due, whoever is or is not
 * watching them. Every other caller reconciles on a read, so a claim nobody
 * opens again (a wallet that retried once and gave up, an owner with more
 * links than a list reconciles) would otherwise never leave PENDING.
 *
 * Least recently checked first: each lookup pushes its row's
 * `nextReconcileAt` forward, so claims that never resolve cannot starve the
 * rest. Returns how many were looked at.
 *
 * ponytail: no index on (status, nextReconcileAt) — the table is small and
 * this runs once per tick. Add a partial index if the scan ever shows up.
 */
export async function reconcileDueWithdrawLinks(
  now: Date = new Date()
): Promise<number> {
  const due = await prisma.withdrawLink.findMany({
    where: {
      status: 'PENDING',
      paymentHash: { not: null },
      OR: [{ nextReconcileAt: null }, { nextReconcileAt: { lte: now } }]
    },
    orderBy: { nextReconcileAt: { sort: 'asc', nulls: 'first' } },
    take: SWEEP_BATCH
  })
  for (let i = 0; i < due.length; i += SWEEP_CONCURRENCY) {
    await Promise.all(
      due.slice(i, i + SWEEP_CONCURRENCY).map(reconcileWithdrawLink)
    )
  }
  return due.length
}
