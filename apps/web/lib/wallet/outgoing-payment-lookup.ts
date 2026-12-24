import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import {
  getListenerNwcPayment,
  listenerNwcRequest,
  type ResolvedListenerConfig
} from '@/lib/wallet/drivers/listener-transport'
import { asPreFlightCode } from '@/lib/wallet/payment-outcome'

/** Wallet answers that say nothing about the payment: ask again later. */
const TRANSIENT_WALLET_ERRORS = new Set(['RATE_LIMITED', 'INTERNAL'])

export type OutgoingPaymentLookup =
  /** Paid: the preimage matches the payment hash. */
  | { outcome: 'SETTLED'; preimage: string; feesPaidMsats: number }
  /**
   * - `IN_FLIGHT`: in flight, or reported settled without a preimage that
   *   proves it.
   * - `UNCHECKED`: the wallet could not be asked, so the payment may yet settle.
   * - `NO_EVIDENCE`: the wallet answered, but not about this payment. Enough to
   *   let the wallet's own rejection stand, never to write off a payment whose
   *   outcome is unknown.
   * - `EXPIRED`: the invoice expired. A wallet can answer this for any payment
   *   that has not settled, in flight or failed, so it says neither.
   * - `NOT_PAID`: the wallet rules the payment out. `state` is `failed` when it
   *   said so, absent when it knows no such payment. `createdAt` is the wallet's
   *   own date for the payment it reports (ms).
   */
  | {
      outcome:
        'IN_FLIGHT' | 'UNCHECKED' | 'NO_EVIDENCE' | 'EXPIRED' | 'NOT_PAID'
      state?: string
      createdAt?: number
      error?: unknown
    }

/**
 * Ask the source wallet what became of an outgoing payment. A wallet can
 * report a failure for a payment whose HTLC is still in flight or has settled,
 * and an HTLC can outlive its invoice, so a payment whose outcome is unknown is
 * paid again only when `ruleOutPayment` says so.
 */
export async function lookupOutgoingPayment(
  bridge: ResolvedListenerConfig,
  connectionString: string,
  paymentHash: string
): Promise<OutgoingPaymentLookup> {
  let tx:
    | {
        type?: string
        state?: string
        preimage?: string
        fees_paid?: number
        created_at?: number
      }
    | undefined
  try {
    tx = await listenerNwcRequest(bridge, {
      connectionString,
      method: 'lookup_invoice',
      params: { payment_hash: paymentHash }
    })
  } catch (error) {
    // A busy wallet, a bridge that is down or no answer at all says nothing
    // about the payment.
    if (
      !(error instanceof DriverRemoteError) ||
      TRANSIENT_WALLET_ERRORS.has(error.code ?? '')
    ) {
      return { outcome: 'UNCHECKED', error }
    }
    // Only "no such payment" rules it out. A wallet that refuses the lookup,
    // or cannot do one, has not said the money stayed.
    return error.code === 'NOT_FOUND'
      ? { outcome: 'NOT_PAID' }
      : { outcome: 'NO_EVIDENCE', error }
  }
  if (tx?.state === 'failed') {
    return {
      outcome: 'NOT_PAID',
      state: 'failed',
      ...(tx.created_at ? { createdAt: tx.created_at * 1000 } : {})
    }
  }
  // `incoming` is the invoice itself, when the source wallet also issued it.
  // `accepted` is a hold invoice with the funds locked. Otherwise, unpaid, it
  // reads `pending` for as long as it lives, whatever became of the payment.
  if (tx?.type === 'incoming' && tx.state !== 'settled') {
    return {
      outcome: tx.state === 'accepted' ? 'IN_FLIGHT' : 'NO_EVIDENCE',
      state: tx.state
    }
  }
  if (tx?.state === 'expired') return { outcome: 'EXPIRED', state: 'expired' }
  // Settled, or a wallet that reports settlement through the preimage alone.
  if (
    tx?.state === 'pending' ||
    !tx?.preimage ||
    !preimageMatchesPaymentHash(tx.preimage, paymentHash)
  ) {
    return { outcome: 'IN_FLIGHT', state: tx?.state }
  }
  return {
    outcome: 'SETTLED',
    preimage: tx.preimage,
    feesPaidMsats: tx.fees_paid ?? 0
  }
}

/**
 * Error codes we write ourselves on an attempt. All but `DESTINATION_CHANGED`
 * prove that it was not paid:
 *
 * - `CONFIRMED_FAILED`: a lookup answered `failed`. The wallet may stop saying
 *   so once the invoice expires.
 * - `NOT_DISPATCHED`: the listener never handed it to the wallet.
 * - `EXPIRED_UNPAID`: ruled out, and then its invoice expired.
 * - `DESTINATION_CHANGED(_CONFIRMED)`: the destination was changed afterwards.
 */
export const CONFIRMED_FAILED = 'payment_failed_confirmed'
export const NOT_DISPATCHED = 'payment_not_dispatched'
export const EXPIRED_UNPAID = 'invoice_expired_unpaid'
export const DESTINATION_CHANGED = 'destination_changed'
export const DESTINATION_CHANGED_CONFIRMED = 'destination_changed_confirmed'

const OWN_PROOFS = new Set<string>([
  CONFIRMED_FAILED,
  NOT_DISPATCHED,
  EXPIRED_UNPAID,
  DESTINATION_CHANGED_CONFIRMED
])

/** Whether a rejected attempt's own error code proves no money left. */
export function provesNotPaid(errorCode: string | null | undefined): boolean {
  return OWN_PROOFS.has(errorCode ?? '') || asPreFlightCode(errorCode) !== null
}

/** The owner changed the destination after this attempt. */
export function isSuperseded(errorCode: string | null | undefined): boolean {
  return (
    errorCode === DESTINATION_CHANGED ||
    errorCode === DESTINATION_CHANGED_CONFIRMED
  )
}

/**
 * The wallet's own code when the listener passed one on, else the listener's.
 * A wallet that answers with one of our own codes does not get to use it.
 */
export function paymentErrorCode(result: {
  error?: { code: string; walletErrorCode?: string }
}): string | null {
  const walletCode = result.error?.walletErrorCode
  return walletCode &&
    walletCode !== DESTINATION_CHANGED &&
    !OWN_PROOFS.has(walletCode)
    ? walletCode
    : (result.error?.code ?? null)
}

/** The fields the proxy's and wallet forwarding's attempts have in common. */
export interface PaymentAttempt {
  id: string
  requestId: string
  paymentHash: string
  status: string
  errorCode: string | null
  createdAt: Date
}

type AttemptStatus = 'PENDING' | 'UNKNOWN' | 'REJECTED' | 'EXPIRED'

/** `prisma.proxyForwardAttempt` or `prisma.remoteWalletForwardAttempt`. */
export interface AttemptTable {
  findMany(args: {
    where: { paymentHash: string; id: { not: string } }
  }): PromiseLike<PaymentAttempt[]>
  updateMany(args: {
    where: { id: { in: string[] }; status: { in: AttemptStatus[] } }
    data: {
      status: 'REJECTED' | 'UNKNOWN'
      errorCode?: string
      errorMessage?: string
      resolvedAt: Date | null
    }
  }): PromiseLike<{ count: number }>
}

const UNSETTLED: AttemptStatus[] = ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED']

/** `NWC_REQUEST_RETENTION_DAYS` in the listener. */
const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * The error code for an attempt the listener's journal closed without paying.
 * The journal is written before anything is sent, so `not_started` means this
 * request never was, unless an older entry may have been pruned since.
 */
export function journalErrorCode(
  journal: {
    status: string
    error?: { code: string; walletErrorCode?: string }
  },
  attempt: Pick<PaymentAttempt, 'createdAt'>
): string {
  return journal.status === 'not_started' &&
    Date.now() - attempt.createdAt.getTime() < JOURNAL_RETENTION_MS
    ? NOT_DISPATCHED
    : (paymentErrorCode(journal) ?? journal.status)
}

/**
 * Codes that may hide a better one in the journal: written over the wallet's,
 * or before the journal had an entry.
 */
const JOURNAL_MAY_KNOW = new Set([
  'invoice_expired',
  'wallet_error',
  'wallet_not_ready',
  'wallet_not_found',
  DESTINATION_CHANGED
])

function isProven(attempt: PaymentAttempt): boolean {
  return (
    (attempt.status === 'REJECTED' || attempt.status === 'EXPIRED') &&
    provesNotPaid(attempt.errorCode)
  )
}

/**
 * The attempt a wallet's `failed` is about. Every retry of one invoice shares
 * its payment hash, so the answer can be about an earlier one: it counts for
 * the latest attempt only when that is the only one sent, or when the wallet
 * dates the payment closer to it than to the one before.
 */
function failedAttempt(
  attempts: PaymentAttempt[],
  reportedAt: number | undefined
): PaymentAttempt | null {
  const [latest, earlier] = attempts
    .filter(attempt => attempt.errorCode !== NOT_DISPATCHED)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  if (!latest || !earlier) return latest ?? null
  return reportedAt !== undefined &&
    reportedAt * 2 > latest.createdAt.getTime() + earlier.createdAt.getTime()
    ? latest
    : null
}

/**
 * Whether a payment that `lookup` did not find settled may be paid again, on
 * the same invoice or on another one. A payment hash is ruled out only when
 * every attempt on it is, by its own proof or by what the wallet answers:
 *
 * - it knows no such payment: all of them are.
 * - `failed`: the attempt it is about is, and that is recorded.
 * - it cannot tell (`NO_EVIDENCE`): the ones it rejected itself are.
 * - `expired`: none is. Each needs its own proof.
 *
 * `attempt` is the latest one. `unproven` lists those without a proof of their
 * own, which a payment can have and still be ruled out.
 */
export async function ruleOutPayment(
  table: AttemptTable,
  bridge: ResolvedListenerConfig,
  attempt: PaymentAttempt,
  lookup: OutgoingPaymentLookup
): Promise<{ ruledOut: boolean; unproven: PaymentAttempt[] }> {
  const attempts = [
    attempt,
    ...(await table.findMany({
      where: { paymentHash: attempt.paymentHash, id: { not: attempt.id } }
    }))
  ].map(row => ({ ...row }))

  if (lookup.outcome === 'NOT_PAID' && lookup.state !== 'failed') {
    // Nothing is left to wait for: an earlier attempt held as unknown would
    // keep its owner from ever changing the destination.
    const held = attempts.filter(
      row => row.id !== attempt.id && row.status === 'UNKNOWN'
    )
    if (held.length > 0) {
      await table.updateMany({
        where: {
          id: { in: held.map(row => row.id) },
          status: { in: UNSETTLED }
        },
        data: { status: 'REJECTED', resolvedAt: new Date() }
      })
    }
    return { ruledOut: true, unproven: attempts.filter(row => !isProven(row)) }
  }

  if (lookup.outcome !== 'UNCHECKED') {
    await Promise.all(
      attempts
        .filter(
          row =>
            row.status !== 'SUCCEEDED' &&
            JOURNAL_MAY_KNOW.has(row.errorCode ?? '')
        )
        .map(row => recoverErrorCode(table, bridge, row))
    )
  }
  if (lookup.outcome === 'NOT_PAID') {
    const failed = failedAttempt(attempts, lookup.createdAt)
    if (failed && !isProven(failed)) {
      await reject(
        table,
        failed,
        failed.errorCode === DESTINATION_CHANGED
          ? DESTINATION_CHANGED_CONFIRMED
          : CONFIRMED_FAILED
      )
    }
  }
  const unproven = attempts.filter(row => !isProven(row))
  return {
    ruledOut:
      lookup.outcome === 'NO_EVIDENCE'
        ? unproven.every(row => row.status === 'REJECTED')
        : (lookup.outcome === 'NOT_PAID' || lookup.outcome === 'EXPIRED') &&
          unproven.length === 0,
    unproven
  }
}

async function recoverErrorCode(
  table: AttemptTable,
  bridge: ResolvedListenerConfig,
  attempt: PaymentAttempt
): Promise<void> {
  const journal = await getListenerNwcPayment(bridge, attempt.requestId)
  if (
    !journal ||
    journal.ok ||
    (journal.status !== 'rejected' && journal.status !== 'not_started')
  ) {
    return
  }
  let errorCode = journalErrorCode(journal, attempt)
  if (attempt.errorCode === DESTINATION_CHANGED) {
    if (!provesNotPaid(errorCode)) return
    errorCode = DESTINATION_CHANGED_CONFIRMED
  }
  if (attempt.status === 'REJECTED' && attempt.errorCode === errorCode) return
  await reject(table, attempt, errorCode)
}

async function reject(
  table: AttemptTable,
  attempt: PaymentAttempt,
  errorCode: string
): Promise<void> {
  await table.updateMany({
    where: { id: { in: [attempt.id] }, status: { in: UNSETTLED } },
    data: { status: 'REJECTED', errorCode, resolvedAt: new Date() }
  })
  attempt.status = 'REJECTED'
  attempt.errorCode = errorCode
}

/**
 * A rejected payment that is not ruled out waits as `UNKNOWN`: the next pass
 * re-reads it from there, and an owner cannot re-point money whose attempt is
 * unknown. An attempt with its own proof keeps it, unless the wallet now says
 * the payment is in flight. So does a superseded one, whose marker has to
 * survive. Returns the reason to show, and whether `attempt` itself waits.
 */
export async function holdRejectedPayment(
  table: AttemptTable,
  attempt: PaymentAttempt,
  unproven: PaymentAttempt[],
  lookup: OutgoingPaymentLookup
): Promise<{ reason: string; waits: boolean }> {
  const [errorCode, reason] =
    lookup.outcome === 'UNCHECKED'
      ? [
          'lookup_failed',
          'Rejected payment could not be checked with the source wallet'
        ]
      : lookup.outcome === 'IN_FLIGHT'
        ? ['payment_in_flight', 'Rejected payment is still in flight']
        : [
            'payment_unproven',
            'The source wallet cannot say whether the rejected payment failed'
          ]
  const held = unproven.filter(row => row.errorCode !== DESTINATION_CHANGED)
  const waits =
    held.some(row => row.id === attempt.id) ||
    (lookup.outcome === 'IN_FLIGHT' && !isSuperseded(attempt.errorCode))
  if (waits) {
    await table.updateMany({
      where: { id: { in: [attempt.id] }, status: { in: UNSETTLED } },
      data: {
        status: 'UNKNOWN',
        errorCode,
        errorMessage: reason,
        resolvedAt: null
      }
    })
  }
  // The earlier ones keep their code, which the journal may still improve on.
  const earlier = held.filter(row => row.id !== attempt.id)
  if (earlier.length > 0 && lookup.outcome !== 'UNCHECKED') {
    await table.updateMany({
      where: {
        id: { in: earlier.map(row => row.id) },
        status: { in: UNSETTLED }
      },
      data: { status: 'UNKNOWN', resolvedAt: null }
    })
  }
  return { reason, waits }
}
