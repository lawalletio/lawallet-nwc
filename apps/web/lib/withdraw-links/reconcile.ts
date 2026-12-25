import type { WithdrawLink } from '@/lib/generated/prisma'
import { parseExactPaymentInvoice } from '@/lib/invoice-utils'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { TIMED_OUT, waitAtMost } from '@/lib/wallet/payment-outcome'
import {
  markPaid,
  noteUnresolved,
  releaseClaim,
  WALLET_REPORTS_FAILED
} from './lifecycle'
import { loadSourceWallet } from './source-wallet'

/** Gap after a lookup of one claim, so a polling page can't hammer a wallet. */
export const RECONCILE_INTERVAL_MS = 15_000
/**
 * Wait before the first lookup: the claim request may still be waiting on the
 * driver, which records its own result.
 */
export const RECONCILE_AFTER_MS = 25_000
/** A read is waiting on this lookup, so it gets a short one. */
const LOOKUP_WAIT_MS = 5_000
const MAX_PER_LIST = 5
/** Claims one sweep looks up, and how many of those lookups run at once. */
const SWEEP_BATCH = 20
const SWEEP_CONCURRENCY = 5
/**
 * Nobody waits on the sweep, and on a cold instance one lookup is a relay
 * connect, a wallet handshake and the query: a wallet too slow for the read
 * path's wait would otherwise stay PENDING on every tick. Worst case for a
 * sweep is SWEEP_BATCH / SWEEP_CONCURRENCY rounds of this, 80 s, inside the
 * tick route's `maxDuration`.
 */
const SWEEP_LOOKUP_WAIT_MS = 20_000
/**
 * How long after the invoice's own expiry a reported failure is believed.
 * Covers clock skew and a payment the payee accepted in the last seconds.
 */
export const RELEASE_AFTER_INVOICE_EXPIRY_MS = 10 * 60_000
/**
 * How long after the claim itself a reported failure is believed, at least.
 * The payee picks the invoice's expiry, so on its own that wait could be a
 * minute.
 */
export const RELEASE_AFTER_CLAIM_MS = 24 * 3_600_000
/**
 * The invoice also says how many blocks its last hop may take to settle. The
 * wait covers them at 15 minutes each: half as much again as a block takes.
 */
const RELEASE_WAIT_PER_BLOCK_MS = 15 * 60_000

/**
 * Whether a failure the wallet reported may free the link: the claim is old
 * enough for the invoice it was made with, and that invoice has expired.
 *
 * The evidence is the wallet's own `failed`; the wait only gives it time to
 * revise it. It is not a proof that nothing settles later: a hop on the way
 * can pass a settlement back later than the payee took it. So proof that
 * arrives after a release is still recorded and raised (`settleLateProof`).
 */
function failureIsFinal(
  link: Pick<WithdrawLink, 'bolt11' | 'claimedAt'>,
  now: Date
): boolean {
  if (!link.bolt11 || !link.claimedAt) return false
  try {
    const invoice = parseExactPaymentInvoice(link.bolt11)
    const waitMs = Math.max(
      RELEASE_AFTER_CLAIM_MS,
      invoice.minFinalCltvBlocks * RELEASE_WAIT_PER_BLOCK_MS
    )
    return (
      now.getTime() >= link.claimedAt.getTime() + waitMs &&
      now.getTime() > invoice.expiresAt + RELEASE_AFTER_INVOICE_EXPIRY_MS
    )
  } catch {
    return false
  }
}

/**
 * Asks the paying wallet, read-only, what became of a PENDING claim and
 * records a definitive answer. Never dispatches a payment, so it is safe to
 * call from any read path. Settlement is final even after expiry.
 */
export async function reconcileWithdrawLink(
  link: WithdrawLink,
  options?: LookupOptions
): Promise<WithdrawLink> {
  return (await lookUpWithdrawLink(link, options)).link
}

interface LookupOptions {
  lookupWaitMs?: number
  evenIfNotDue?: boolean
}

/**
 * As `reconcileWithdrawLink`, and says whether the lookup was `skipped`: it was
 * not this call's turn, or its result could not be recorded. A wallet that did
 * not answer in time was asked. So was, for this purpose, one whose connection
 * cannot be used: no later call would get an answer either.
 */
export async function lookUpWithdrawLink(
  link: WithdrawLink,
  { lookupWaitMs = LOOKUP_WAIT_MS, evenIfNotDue = false }: LookupOptions = {}
): Promise<{ link: WithdrawLink; skipped: boolean }> {
  const asked = { link, skipped: false }
  const skipped = { link, skipped: true }
  if (link.status !== 'PENDING' || !link.paymentHash) return skipped
  const now = new Date()
  // Counted from the end of this lookup's wait, so the next one does not start
  // while this one can still answer.
  const lookupMark = new Date(
    now.getTime() + lookupWaitMs + RECONCILE_INTERVAL_MS
  )
  try {
    // Throttle marker, claimed atomically: one lookup at a time per link,
    // however many pages poll. It also tells this lookup from a later one
    // (`evenIfNotDue`): only the last to start may note a failure or release.
    const { count } = await prisma.withdrawLink.updateMany({
      where: {
        id: link.id,
        status: 'PENDING',
        attempt: link.attempt,
        paymentHash: link.paymentHash,
        ...(evenIfNotDue
          ? {}
          : {
              OR: [{ nextReconcileAt: null }, { nextReconcileAt: { lte: now } }]
            })
      },
      data: { nextReconcileAt: lookupMark }
    })
    if (count === 0) return skipped

    const source = await loadSourceWallet(link.walletId, {
      requireSend: false
    })
    if (!source) return asked
    const found = await waitAtMost(
      source.driver
        .lookupPayment(source.config, { paymentHash: link.paymentHash })
        .catch(err => {
          logger.warn({ err, linkId: link.id }, 'withdraw_link.lookup_failed')
          return { state: 'unknown' as const }
        }),
      lookupWaitMs
    )
    if (found === TIMED_OUT || found.state === 'unknown') return asked
    if (found.state === 'settled' && found.preimage) {
      await markPaid(link, {
        preimage: found.preimage,
        feesPaidSats: found.feesPaidSats
      })
    } else if (found.state === 'failed') {
      if (failureIsFinal(link, now)) {
        await releaseClaim(link, 'PAYMENT_FAILED', { lookupMark })
      } else {
        await noteUnresolved(link, {
          reason: WALLET_REPORTS_FAILED,
          lookupMark
        })
      }
    } else if (found.state === 'expired') {
      // About the invoice, not the payment. What counts is whether this
      // wallet reported a failure before, and nothing since contradicts it.
      if (failureIsFinal(link, now)) {
        await releaseClaim(link, 'PAYMENT_FAILED', {
          lookupMark,
          onlyIfNoted: WALLET_REPORTS_FAILED
        })
      }
    } else {
      // In flight again: the failure it reported before was wrong.
      await noteUnresolved(link, {
        reason: 'PAYMENT_PENDING',
        replaces: WALLET_REPORTS_FAILED
      })
    }
    const fresh = await prisma.withdrawLink.findUnique({
      where: { id: link.id }
    })
    return { link: fresh ?? link, skipped: false }
  } catch (err) {
    logger.warn({ err, linkId: link.id }, 'withdraw_link.reconcile_failed')
    return skipped
  }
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
    (await Promise.all(pending.map(l => reconcileWithdrawLink(l)))).map(l => [
      l.id,
      l
    ])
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
  const after: WithdrawLink[] = []
  for (let i = 0; i < due.length; i += SWEEP_CONCURRENCY) {
    after.push(
      ...(await Promise.all(
        due
          .slice(i, i + SWEEP_CONCURRENCY)
          .map(l =>
            reconcileWithdrawLink(l, { lookupWaitMs: SWEEP_LOOKUP_WAIT_MS })
          )
      ))
    )
  }
  if (due.length > 0) {
    const count = (status: WithdrawLink['status']) =>
      after.filter(l => l.status === status).length
    // The only place an operator sees claims that never resolve: `unresolved`
    // staying above zero tick after tick is a wallet that does not answer.
    logger.info(
      {
        looked: due.length,
        paid: count('PAID'),
        released: count('ACTIVE'),
        unresolved: count('PENDING')
      },
      'withdraw_link.sweep'
    )
  }
  return due.length
}
