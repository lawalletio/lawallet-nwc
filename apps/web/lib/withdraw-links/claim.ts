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
import {
  GATE_TIMEOUT,
  markPaid,
  noteUnresolved,
  releaseClaim
} from './lifecycle'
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
 * conditional update: wallet still ACTIVE, link ACTIVE, not revoked, not
 * expired → PENDING) → pay with a per-attempt requestId → resolve exactly
 * once. Nothing before the gate can dispatch, and only the single gate winner
 * ever does.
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
  if (!source) throw walletCannotPay()

  const now = new Date()
  const nextReconcileAt = new Date(now.getTime() + RECONCILE_AFTER_MS)
  let gate: { attempt: number | null } | undefined
  try {
    // The gate and its ledger row are one statement: they commit or fail
    // together. A wallet lookup by hash can't tell attempts apart, so a hash
    // is paid at most once ever, on any link; a reused one violates a unique
    // index and takes the gate's update down with it.
    // NOT EXISTS: a released claim whose proof arrived late means the link is
    // paid, even in the instant before its row says so.
    // ponytail: expiry compared on the app clock (NTP-synced hosts); move to
    // a raw `now()` predicate if hosts ever drift meaningfully.
    // The wallet was read earlier, so it has to be ACTIVE here too. `FOR SHARE`
    // makes the claim and a change of that wallet wait for each other: a
    // removal sees this claim, or the claim sees the wallet gone. It comes
    // before the link's lock because an account that moves or is deleted takes
    // them in that order; the other way round the two can deadlock.
    // The transaction is for a reply we stop waiting for (pg's `query_timeout`
    // rejects the call, the statement runs on): no COMMIT follows, so it rolls
    // back. Sent on its own it would still commit a claim nobody pays, and no
    // lookup can release a hash the wallet never saw.
    // No row: the wallet is not ACTIVE. A row without `attempt`: the link is
    // not open.
    ;[gate] = await prisma.$transaction(
      tx => tx.$queryRaw<{ attempt: number | null }[]>`
      WITH source AS (
        SELECT "id" FROM "RemoteWallet"
         WHERE "id" = ${link.walletId}
           AND "status" = 'ACTIVE'
           FOR SHARE
      ), gate AS (
        UPDATE "WithdrawLink"
           SET "status" = 'PENDING',
               "paymentHash" = ${invoice.paymentHash},
               "bolt11" = ${invoice.bolt11},
               "claimedAt" = ${now},
               "attempt" = "attempt" + 1,
               "lastError" = NULL,
               "nextReconcileAt" = ${nextReconcileAt},
               "updatedAt" = ${now}
         WHERE "id" = ${link.id}
           AND "status" = 'ACTIVE'
           AND "revokedAt" IS NULL
           AND "expiresAt" > ${now}
           AND EXISTS (SELECT 1 FROM source)
           AND NOT EXISTS (
             SELECT 1 FROM "WithdrawLinkAttempt" a
              WHERE a."linkId" = "WithdrawLink"."id"
                AND a."preimage" IS NOT NULL
           )
        RETURNING "id", "paymentHash", "attempt", "claimedAt"
      ), ledger AS (
        INSERT INTO "WithdrawLinkAttempt"
               ("paymentHash", "linkId", "attempt", "createdAt")
        SELECT "paymentHash", "id", "attempt", "claimedAt" FROM gate
      )
      SELECT gate."attempt" FROM source LEFT JOIN gate ON TRUE`
    )
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ClaimRejection(
        'INVOICE_ALREADY_USED',
        'This invoice was already used. Create a new one.'
      )
    }
    throw err
  }

  if (!gate?.attempt) {
    // Lost the gate. A concurrent request with this same invoice is just a
    // retry of the winner; anything else is told why the link is closed.
    const current = await prisma.withdrawLink.findUnique({
      where: { id: link.id }
    })
    if (current?.paymentHash === invoice.paymentHash) {
      const repeat = repeatOutcome(current)
      if (repeat) return repeat
    }
    assertClaimable(current)
    if (!gate) throw walletCannotPay()
    throw new ClaimRejection(
      'ALREADY_CLAIMED',
      'This withdraw link has already been claimed.'
    )
  }

  // The row as the gate left it, without reading it again.
  const claim: WithdrawLink = {
    ...link,
    status: 'PENDING',
    paymentHash: invoice.paymentHash,
    bolt11: invoice.bolt11,
    claimedAt: now,
    attempt: gate.attempt,
    lastError: null,
    nextReconcileAt
  }
  logger.info(
    { linkId: claim.id, attempt: claim.attempt },
    'withdraw_link.claimed'
  )

  // Nothing has left the server yet and this request alone holds the claim
  // (this attempt, this hash), so a slow gate reply is refused and the claim
  // released, like a pre-flight rejection. Reconciliation starts asking the
  // wallet about this hash RECONCILE_AFTER_MS after `now`, and there is still
  // work between here and the payment request leaving (settings read, relay
  // connect, the wallet's info lookup), so the cut-off leaves that work
  // PAY_WAIT_MS before the first lookup.
  if (Date.now() - now.getTime() >= RECONCILE_AFTER_MS - PAY_WAIT_MS) {
    logger.warn(
      { linkId: claim.id, attempt: claim.attempt },
      'withdraw_link.gate_reply_too_late'
    )
    await releaseClaim(claim, GATE_TIMEOUT)
    throw nothingSent()
  }
  return pay(claim, source, invoice.bolt11)
}

/** Refused before the claim was recorded: the link's wallet can't pay now. */
function walletCannotPay(): ClaimRejection {
  return new ClaimRejection(
    'UNAVAILABLE',
    "This link can't be paid right now. Try again later."
  )
}

/** The claim was released before anything left the server. */
function nothingSent(): ClaimRejection {
  return new ClaimRejection(
    'UNAVAILABLE',
    "This link can't be paid right now. Nothing was sent — try again later."
  )
}

/** A raw statement's unique violation: Prisma wraps the driver's 23505. */
function isUniqueViolation(err: unknown): boolean {
  const meta = (err as { meta?: unknown } | null)?.meta as
    { driverAdapterError?: { cause?: { originalCode?: string } } } | undefined
  return meta?.driverAdapterError?.cause?.originalCode === '23505'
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
    throw nothingSent()
  }
  return settled
}
