import { after } from 'next/server'
import type { WithdrawLink } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { prisma } from '@/lib/prisma'
import {
  preFlightRejectionCode,
  TIMED_OUT,
  waitAtMost
} from '@/lib/wallet/payment-outcome'
import { ClaimRejection, validateClaimInvoice } from './invoice'
import { markPaid, noteUnresolved, releaseClaim } from './lifecycle'
import { RECONCILE_AFTER_MS, reconcileWithdrawLink } from './reconcile'
import { loadSourceWallet } from './source-wallet'
import { effectiveStatus } from './status'
import { hashToken, isWellFormedToken } from './token'

/**
 * How long a claim request waits on the wallet. Past it the payment keeps
 * going and the link stays PENDING; the landing polls and reconciliation
 * records the outcome.
 */
export const PAY_WAIT_MS = 20_000

export type ClaimOutcome = 'PAID' | 'PENDING'

export async function findLinkByToken(
  token: unknown
): Promise<WithdrawLink | null> {
  if (!isWellFormedToken(token)) return null
  return prisma.withdrawLink.findUnique({
    where: { tokenHash: hashToken(token) }
  })
}

/** Throws the reason a link can't take a new claim, if any. */
export function assertClaimable(
  link: WithdrawLink | null,
  now = Date.now()
): asserts link is WithdrawLink {
  if (!link) {
    throw new ClaimRejection('NOT_FOUND', 'This withdraw link does not exist.')
  }
  switch (effectiveStatus(link, now)) {
    case 'ACTIVE':
      return
    case 'EXPIRED':
      throw new ClaimRejection('EXPIRED', 'This withdraw link has expired.')
    case 'REVOKED':
      throw new ClaimRejection(
        'REVOKED',
        'This withdraw link was cancelled by its creator.'
      )
    default:
      throw new ClaimRejection(
        'ALREADY_CLAIMED',
        'This withdraw link has already been claimed.'
      )
  }
}

/** A repeat of the claim already on the row: answer it, never pay again. */
function repeatOutcome(link: WithdrawLink): ClaimOutcome | null {
  if (link.status === 'PAID') return 'PAID'
  if (link.status === 'PENDING') return 'PENDING'
  return null
}

/**
 * Pays `rawInvoice` from the link's wallet, at most once per link.
 *
 * Order: validate the invoice (nothing consumed on failure; a repeat of the
 * current claim is exempt from the lifetime check) → answer a repeat of the
 * current claim from the row → check the paying wallet → the gate (one
 * conditional update: ACTIVE, not revoked, not expired → PENDING) → pay with a
 * per-attempt requestId → resolve exactly once. Nothing before the gate can
 * dispatch, and only the single gate winner ever does.
 */
export async function claimWithdrawLink(
  initial: WithdrawLink,
  rawInvoice: string
): Promise<ClaimOutcome> {
  const invoice = validateClaimInvoice(rawInvoice, initial.amountSats, {
    // Only a claim still on the row can be repeated. A released claim's
    // invoice gets the full check, and the attempt table refuses its hash.
    repeatOf:
      initial.status === 'PENDING' || initial.status === 'PAID'
        ? initial.paymentHash
        : null
  })
  let link = initial

  if (link.paymentHash === invoice.paymentHash) {
    link = await reconcileWithdrawLink(link)
    const repeat = repeatOutcome(link)
    if (repeat) return repeat
  }
  assertClaimable(link)

  const source = await loadSourceWallet(link.walletId, {
    requireSend: true,
    ownerId: link.userId
  })
  if (!source) {
    throw new ClaimRejection(
      'UNAVAILABLE',
      "This link can't be paid right now. Try again later."
    )
  }

  const now = new Date()
  let won: number
  try {
    won = await prisma.$transaction(async tx => {
      // ponytail: expiry compared on the app clock (NTP-synced hosts); move to
      // a raw `now()` predicate if hosts ever drift meaningfully.
      const { count } = await tx.withdrawLink.updateMany({
        where: {
          id: link.id,
          status: 'ACTIVE',
          revokedAt: null,
          expiresAt: { gt: now },
          // A released claim whose proof arrived late: the link is paid, even
          // in the instant before its row says so.
          attempts: { none: { preimage: { not: null } } }
        },
        data: {
          status: 'PENDING',
          paymentHash: invoice.paymentHash,
          bolt11: invoice.bolt11,
          claimedAt: now,
          attempt: { increment: 1 },
          lastError: null,
          nextReconcileAt: new Date(now.getTime() + RECONCILE_AFTER_MS)
        }
      })
      if (count === 0) return 0
      // A wallet lookup by hash can't tell attempts apart, so a hash is paid
      // at most once ever, on any link. A reused one fails this insert and
      // rolls the gate back.
      const row = await tx.withdrawLink.findUnique({
        where: { id: link.id },
        select: { attempt: true }
      })
      await tx.withdrawLinkAttempt.create({
        data: {
          paymentHash: invoice.paymentHash,
          linkId: link.id,
          attempt: row!.attempt
        }
      })
      return count
    })
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'P2002') {
      throw new ClaimRejection(
        'INVOICE_ALREADY_USED',
        'This invoice was already used. Create a new one.'
      )
    }
    throw err
  }

  const current = await prisma.withdrawLink.findUnique({
    where: { id: link.id }
  })
  if (won === 0) {
    // Lost the gate. A concurrent request with this same invoice is just a
    // retry of the winner; anything else is told why the link is closed.
    if (current?.paymentHash === invoice.paymentHash) {
      const repeat = current && repeatOutcome(current)
      if (repeat) return repeat
    }
    assertClaimable(current)
    throw new ClaimRejection(
      'ALREADY_CLAIMED',
      'This withdraw link has already been claimed.'
    )
  }
  if (!current || current.paymentHash !== invoice.paymentHash) {
    // Cannot happen: only the gate winner sets paymentHash while PENDING.
    throw new Error('withdraw link claim row changed under the gate')
  }

  logger.info(
    { linkId: current.id, attempt: current.attempt },
    'withdraw_link.claimed'
  )
  return pay(current, source, invoice.bolt11)
}

async function pay(
  link: WithdrawLink,
  source: NonNullable<Awaited<ReturnType<typeof loadSourceWallet>>>,
  bolt11: string
): Promise<ClaimOutcome> {
  // Records the wallet's answer whenever it comes, even after we stop waiting.
  const outcome = Promise.resolve()
    .then(() =>
      source.driver.payInvoice(
        source.config,
        { bolt11 },
        {
          walletId: source.wallet.id,
          requestId: `${link.id}:${link.attempt}`,
          paymentHash: link.paymentHash!
        }
      )
    )
    .then(
      async (result): Promise<ClaimOutcome | 'RELEASED'> => {
        if (await markPaid(link, result)) return 'PAID'
        // Not applied: a webhook or reconcile may have recorded it first, or
        // the proof was bad (stays PENDING). The row knows which.
        const row = await prisma.withdrawLink.findUnique({
          where: { id: link.id },
          select: { status: true }
        })
        return row?.status === 'PAID' ? 'PAID' : 'PENDING'
      },
      async (error): Promise<ClaimOutcome | 'RELEASED'> => {
        const code = preFlightRejectionCode(error)
        if (code) {
          await releaseClaim(link, code)
          return 'RELEASED'
        }
        // A timeout, PAYMENT_FAILED, a dropped relay… the payment may be out
        // there (or held on purpose). Stay PENDING until a lookup proves it.
        logger.warn(
          { err: error, linkId: link.id },
          'withdraw_link.payment_outcome_unknown'
        )
        reportError(error, 'withdraw-link', 'warning')
        await noteUnresolved(link, {
          reason: 'OUTCOME_UNKNOWN',
          replaces: null
        })
        // Ask now: with a short invoice the next lookup may come too late to
        // see a failure reported.
        const asked = await reconcileWithdrawLink(link, { evenIfNotDue: true })
        return asked.status === 'PAID' ? 'PAID' : 'PENDING'
      }
    )
    .catch(err => {
      logger.error({ err, linkId: link.id }, 'withdraw_link.settle_failed')
      return 'PENDING' as const
    })

  const settled = await waitAtMost(outcome, PAY_WAIT_MS)
  if (settled === TIMED_OUT) {
    // Inside a request `after()` keeps a serverless function alive until the
    // late answer is recorded, instead of freezing it once we respond.
    try {
      after(outcome)
    } catch {
      // Not in a request scope — the payment is already running.
    }
    return 'PENDING'
  }
  if (settled === 'RELEASED') {
    throw new ClaimRejection(
      'UNAVAILABLE',
      "This link can't be paid right now. Nothing was sent — try again later."
    )
  }
  return settled
}
