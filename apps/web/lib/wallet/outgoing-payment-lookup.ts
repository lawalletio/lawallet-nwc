import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { DriverRemoteError, NOT_SENT } from '@/lib/wallet/drivers/errors'
import {
  getListenerNwcPayment,
  listenerNwcRequest,
  type ResolvedListenerConfig
} from '@/lib/wallet/drivers/listener-transport'
import { asPreFlightCode, normalizeCode } from '@/lib/wallet/payment-outcome'

/** Wallet answers that say nothing about the payment: ask again later. */
const TRANSIENT_WALLET_ERRORS = new Set(['RATE_LIMITED', 'INTERNAL'])

export type OutgoingPaymentLookup =
  /** Paid: the preimage matches the payment hash. */
  | { outcome: 'SETTLED'; preimage: string; feesPaidMsats: number }
  /**
   * - `IN_FLIGHT`: in flight, or reported settled without a preimage that
   *   proves it.
   * - `UNCHECKED`: the wallet could not be asked, so the payment may yet settle.
   * - `NO_EVIDENCE`: the wallet answered, but not about this payment.
   * - `EXPIRED`: the invoice expired. A wallet can answer this for any payment
   *   that has not settled, in flight or failed, so it says neither.
   * - `NOT_PAID`: the wallet rules the payment out. `state` is `failed` when it
   *   said so, absent when it knows no such payment.
   *
   * `createdAt` is the wallet's own date for the payment it reports (ms).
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
 * paid again only when `reviewForward` says so.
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
  // An `incoming` record dates the invoice, not a payment of it.
  const recorded =
    tx?.created_at && tx.type !== 'incoming'
      ? { createdAt: tx.created_at * 1000 }
      : {}
  if (tx?.state === 'failed') {
    return { outcome: 'NOT_PAID', state: 'failed', ...recorded }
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
    return { outcome: 'IN_FLIGHT', state: tx?.state, ...recorded }
  }
  return {
    outcome: 'SETTLED',
    preimage: tx.preimage,
    feesPaidMsats: tx.fees_paid ?? 0
  }
}

/**
 * When a forward may be paid again. The proxy and wallet forwarding share this.
 *
 * Each attempt stores its own evidence:
 *
 * - `unpaidProof`, why no money left with it. Never removed.
 *   - `NOT_DISPATCHED`: the listener never handed it to the wallet.
 *   - `REJECTED_BEFORE_SENDING`: the wallet's code is a pre-flight rejection.
 *   - `NO_RECORD`: the wallet answered it, and later knew no such payment.
 *   - `CONFIRMED_FAILED`: a lookup answered `failed`, about this attempt.
 * - `inDoubt`, that it may still settle: the wallet said `pending`, whatever
 *   the attempt's proof; or, on an attempt without one, it said `expired` or
 *   could not say. Only `failed` or "no such payment" removes it.
 *
 * An attempt is ruled out when it has a proof and no doubt. Retries of one
 * invoice share its payment hash, and a payment hash is ruled out when every
 * attempt with it is. **A forward is paid, on the same invoice or on a new one,
 * only when every payment hash it has used is ruled out.** Until then what is
 * not ruled out is `UNKNOWN`, in the same pass: nothing pays it again, and its
 * owner cannot re-point the money.
 */
export type UnpaidProof =
  | 'NOT_DISPATCHED'
  | 'REJECTED_BEFORE_SENDING'
  | 'NO_RECORD'
  | 'CONFIRMED_FAILED'

/** The fields the proxy's and wallet forwarding's attempts have in common. */
export interface PaymentAttempt {
  id: string
  requestId: string
  paymentHash: string
  status: string
  errorCode: string | null
  unpaidProof: string | null
  inDoubt: boolean
  walletRecordAt: Date | null
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}

type AttemptStatus = 'PENDING' | 'UNKNOWN' | 'REJECTED' | 'EXPIRED'

interface AttemptData {
  status?: 'REJECTED' | 'UNKNOWN'
  errorCode?: string
  errorMessage?: string | null
  unpaidProof?: UnpaidProof
  inDoubt?: boolean
  walletRecordAt?: Date
  resolvedAt?: Date | null
  updatedAt?: Date
}

interface AttemptFilter {
  id?: { notIn: string[] }
  paymentHash?: string
  proxyPaymentId?: string
  legId?: string
  OR?: object[]
}

/** Which attempts belong to one forward. */
type Forward = Pick<AttemptFilter, 'proxyPaymentId' | 'legId' | 'OR'>

/** `prisma.proxyForwardAttempt` or `prisma.remoteWalletForwardAttempt`. */
export interface AttemptTable<A extends PaymentAttempt> {
  findMany(args: { where: AttemptFilter }): PromiseLike<A[]>
  updateMany(args: {
    where: {
      id: string
      status: { in: AttemptStatus[] }
      updatedAt?: Date
      errorCode?: null
      inDoubt?: false
    }
    data: AttemptData
  }): PromiseLike<{ count: number }>
}

/** Every status a settlement can still replace. */
const UNSETTLED: AttemptStatus[] = ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED']

/** Marks an attempt whose destination the owner changed afterwards. */
export const DESTINATION_CHANGED = 'destination_changed'

/** The owner changed the destination after this attempt. */
export function isSuperseded(attempt: { errorCode: string | null }): boolean {
  return attempt.errorCode === DESTINATION_CHANGED
}

/** An attempt's proof. Rows older than the column may carry it in the code. */
export function unpaidProof(
  attempt: Pick<PaymentAttempt, 'status' | 'errorCode' | 'unpaidProof'>
): UnpaidProof | null {
  if (attempt.unpaidProof) return attempt.unpaidProof as UnpaidProof
  return isClosed(attempt) && asPreFlightCode(attempt.errorCode) !== null
    ? 'REJECTED_BEFORE_SENDING'
    : null
}

/** Whether no money left, or can still leave, with this attempt. */
export function isRuledOut(attempt: PaymentAttempt): boolean {
  return isClosed(attempt) && unpaidProof(attempt) !== null && !attempt.inDoubt
}

function isClosed(attempt: Pick<PaymentAttempt, 'status'>): boolean {
  return attempt.status === 'REJECTED' || attempt.status === 'EXPIRED'
}

/** `NWC_REQUEST_RETENTION_DAYS` in the listener. */
const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** The listener's journal still holds this attempt if it was ever submitted. */
function inJournalRetention(attempt: Pick<PaymentAttempt, 'createdAt'>) {
  return Date.now() - attempt.createdAt.getTime() < JOURNAL_RETENTION_MS
}

/**
 * Whether an attempt with no journal entry may be submitted with its own
 * request id. Not one the wallet may have, nor one old enough for the listener
 * to have forgotten it.
 */
export function maySubmitAgain(attempt: PaymentAttempt): boolean {
  return !attempt.inDoubt && inJournalRetention(attempt)
}

interface PaymentFailure {
  status: string
  error?: { code: string; message?: string; walletErrorCode?: string }
}

/**
 * The wallet's own code when the listener passed one on, else the listener's.
 * A wallet does not get to use our own codes: `NOT_SENT` says that this process
 * never published a request, which no wallet can know.
 */
export function paymentErrorCode(result: PaymentFailure): string | null {
  const walletCode = result.error?.walletErrorCode
  return walletCode &&
    walletCode !== DESTINATION_CHANGED &&
    normalizeCode(walletCode) !== NOT_SENT
    ? walletCode
    : (result.error?.code ?? null)
}

/**
 * What to store on a rejected attempt. `neverSent`: `not_started` is about the
 * attempt itself, not only about its last submission.
 */
export function rejection(result: PaymentFailure, neverSent: boolean) {
  const errorCode = paymentErrorCode(result) ?? result.status
  const proof: UnpaidProof | null =
    neverSent && result.status === 'not_started'
      ? 'NOT_DISPATCHED'
      : asPreFlightCode(errorCode)
        ? 'REJECTED_BEFORE_SENDING'
        : null
  return {
    status: 'REJECTED' as const,
    errorCode,
    errorMessage: result.error?.message ?? null,
    resolvedAt: new Date(),
    ...(proof ? { unpaidProof: proof } : {})
  }
}

/**
 * The same, from the listener's journal. It is written before anything is
 * sent, so `not_started` there means the attempt never was, unless an older
 * entry may have been pruned since.
 */
export function journalRejection(
  journal: PaymentFailure,
  attempt: Pick<PaymentAttempt, 'createdAt'>
) {
  return rejection(journal, inJournalRetention(attempt))
}

/** Codes written over a better one, or before the journal had an entry. */
const JOURNAL_MAY_KNOW = new Set([
  'invoice_expired',
  'wallet_error',
  'wallet_not_ready',
  'wallet_not_found',
  DESTINATION_CHANGED
])

/** How far apart the wallet's clock and ours may be. */
const CLOCK_SKEW_MS = 60_000

/**
 * The attempt the wallet's record is about, when several used the invoice.
 * An attempt is created right before it is sent, and only once the ones before
 * it are over, so a record is about the latest attempt when it is newer than
 * that attempt and is not a record already seen for an earlier one. Null when
 * it cannot be told: then it says nothing about any of them.
 */
function recordedAttempt<A extends PaymentAttempt>(
  newestFirst: A[],
  recordedAt: number | undefined
): A | null {
  const [latest, ...earlier] = newestFirst
  if (!latest || earlier.length === 0) return latest ?? null
  if (recordedAt === undefined) return null
  const sinceCreated = recordedAt - latest.createdAt.getTime()
  if (
    sinceCreated < -CLOCK_SKEW_MS ||
    earlier.some(row => (row.walletRecordAt?.getTime() ?? 0) >= recordedAt)
  ) {
    return recordedAttempt(earlier, recordedAt)
  }
  // Too close to call, unless the record of each earlier one is known.
  const told = earlier.every(
    row => row.walletRecordAt !== null || row.unpaidProof === 'NO_RECORD'
  )
  return told || sinceCreated > CLOCK_SKEW_MS ? latest : null
}

/**
 * Updates a row and its copy, unless a settlement got there first. A doubt is
 * always written: another worker may have removed the one in the copy.
 */
async function store(
  table: AttemptTable<PaymentAttempt>,
  row: PaymentAttempt,
  data: AttemptData
): Promise<void> {
  const changed = Object.entries(data).some(
    ([key, value]) =>
      key !== 'resolvedAt' && row[key as keyof PaymentAttempt] !== value
  )
  if (!changed && !data.inDoubt) return
  await table.updateMany({
    where: { id: row.id, status: { in: UNSETTLED } },
    data
  })
  Object.assign(row, data)
}

/** Takes what the listener's journal still knows about a closed attempt. */
async function readJournal(
  table: AttemptTable<PaymentAttempt>,
  bridge: ResolvedListenerConfig,
  row: PaymentAttempt
): Promise<void> {
  if (
    !row.errorCode ||
    !JOURNAL_MAY_KNOW.has(row.errorCode) ||
    row.unpaidProof ||
    row.status === 'SUCCEEDED'
  ) {
    return
  }
  const journal = await getListenerNwcPayment(bridge, row.requestId)
  if (
    !journal ||
    journal.ok ||
    (journal.status !== 'rejected' && journal.status !== 'not_started')
  ) {
    return
  }
  const { errorCode, unpaidProof: proof } = journalRejection(journal, row)
  await store(table, row, {
    ...(isSuperseded(row) ? {} : { errorCode }),
    ...(proof ? { unpaidProof: proof } : {})
  })
}

/**
 * Stores what one lookup says about every attempt with its payment hash. They
 * are all of one forward, and so of the wallet that was asked: the database
 * refuses an invoice that another forward has used.
 */
async function storeAnswer(
  table: AttemptTable<PaymentAttempt>,
  rows: PaymentAttempt[],
  lookup: Exclude<OutgoingPaymentLookup, { outcome: 'SETTLED' }>
): Promise<void> {
  const unsettled = rows.filter(row => row.status !== 'SUCCEEDED')
  const sent = unsettled
    .filter(row => row.unpaidProof !== 'NOT_DISPATCHED' || row.inDoubt)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  const ruleOut = (row: PaymentAttempt, data: AttemptData) =>
    store(table, row, {
      ...data,
      inDoubt: false,
      ...(isClosed(row) ? {} : { status: 'REJECTED', resolvedAt: new Date() })
    })

  if (lookup.outcome === 'NOT_PAID' && lookup.state !== 'failed') {
    // Not one that may still be on its way to the wallet, which refuses it once
    // its invoice has expired.
    for (const row of sent) {
      if (
        row.inDoubt ||
        row.unpaidProof ||
        isClosed(row) ||
        row.expiresAt <= new Date()
      ) {
        await ruleOut(row, { unpaidProof: 'NO_RECORD' })
      }
    }
    return
  }

  const about = recordedAttempt(sent, lookup.createdAt)
  if (lookup.outcome === 'NOT_PAID' && about) {
    await ruleOut(about, {
      ...(unpaidProof(about) ? {} : { unpaidProof: 'CONFIRMED_FAILED' }),
      ...(lookup.createdAt
        ? { walletRecordAt: new Date(lookup.createdAt) }
        : {})
    })
  }
  // In flight, and none of these was sent: somebody else pays the same invoice.
  const suspects = sent.length > 0 ? sent : unsettled
  const doubted =
    lookup.outcome === 'IN_FLIGHT' ? (about ? [about] : suspects) : []
  for (const row of suspects) {
    // One nobody has rejected yet is waiting for its answer, not in doubt,
    // unless the wallet says that it has it.
    if (
      doubted.includes(row) ||
      (!unpaidProof(row) && (isClosed(row) || lookup.outcome === 'EXPIRED'))
    ) {
      await store(table, row, { inDoubt: true })
    }
  }
}

/**
 * Asks the wallet about an attempt whose outcome is unknown, and stores the
 * answer. `ruledOut` is about this attempt alone: `reviewForward` checks the
 * rest before anything is paid.
 */
export async function reviewUnknownAttempt(
  table: AttemptTable<PaymentAttempt>,
  bridge: ResolvedListenerConfig,
  connectionString: string,
  forward: Forward,
  attempt: PaymentAttempt
): Promise<{ lookup: OutgoingPaymentLookup; ruledOut: boolean }> {
  const lookup = await lookupOutgoingPayment(
    bridge,
    connectionString,
    attempt.paymentHash
  )
  if (lookup.outcome === 'SETTLED') return { lookup, ruledOut: false }
  const asked = { ...attempt }
  const others = await table.findMany({
    where: {
      ...forward,
      paymentHash: attempt.paymentHash,
      id: { notIn: [attempt.id] }
    }
  })
  await storeAnswer(table, [asked, ...others.map(row => ({ ...row }))], lookup)
  return { lookup, ruledOut: isRuledOut(asked) }
}

/**
 * The last step before an attempt is submitted, for the first time or again.
 * As they are stored now, it is still open and may be submitted, and every
 * other attempt of the forward is ruled out. One that settled is not.
 *
 * It leaves a mark on the row, `updatedAt`, before anything is sent: whoever
 * submitted it earlier can no longer say that it never was (`storeUnsent`).
 */
export async function claimSubmission(
  table: AttemptTable<PaymentAttempt>,
  forward: Forward,
  attempt: Pick<PaymentAttempt, 'id' | 'updatedAt'>,
  holdsLease: () => Promise<boolean>
): Promise<boolean> {
  const attempts = await table.findMany({ where: forward })
  if (
    !attempts.every(row =>
      row.id === attempt.id
        ? row.status !== 'SUCCEEDED' && !isClosed(row) && maySubmitAgain(row)
        : isRuledOut(row)
    ) ||
    !(await holdsLease())
  ) {
    return false
  }
  const stored = attempts.find(row => row.id === attempt.id) ?? attempt
  const updatedAt = new Date(
    Math.max(Date.now(), stored.updatedAt.getTime() + 1)
  )
  const { count } = await table.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['PENDING', 'UNKNOWN'] },
      updatedAt: stored.updatedAt
    },
    data: { updatedAt }
  })
  if (count === 0) return false
  attempt.updatedAt = updatedAt
  return true
}

/**
 * Closes a new attempt that its worker did not get to send. Only when nobody
 * has touched the row since: a slow worker's lease runs out, and the one that
 * takes over may have sent it. False when somebody has.
 */
export async function storeUnsent(
  table: AttemptTable<PaymentAttempt>,
  attempt: Pick<PaymentAttempt, 'id' | 'updatedAt'>,
  data: ReturnType<typeof rejection>
): Promise<boolean> {
  const { count } = await table.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['PENDING'] },
      updatedAt: attempt.updatedAt,
      errorCode: null,
      inDoubt: false
    },
    data
  })
  return count > 0
}

/** The answer to a first submission that was not made. */
export const NOT_SUBMITTED = {
  ok: false as const,
  status: 'not_started' as const,
  error: {
    code: 'not_submitted',
    message: 'The payment was not sent'
  }
}

export type ForwardReview<A> =
  /** Paid after all: complete the forward with this attempt. */
  | { outcome: 'SETTLED'; attempt: A; preimage: string; feesPaidMsats: number }
  /** Every payment hash is ruled out. `latest` as it is stored now. */
  | { outcome: 'RULED_OUT'; latest: A }
  /**
   * Not yet. `held` is false when everything is ruled out and only the wallet
   * could not be asked: the next pass tries again.
   */
  | {
      outcome: 'WAIT'
      held: boolean
      reason: string
      paymentHash: string
      lookup: OutgoingPaymentLookup
    }

/**
 * Asks the wallet about every payment hash of a forward that is not ruled out,
 * and always about its latest attempt's, stores the answers and applies the
 * rule. Nothing may be paid unless it returns `RULED_OUT`.
 *
 * A payment of the same invoice made elsewhere, by hand or by a card, is seen
 * only through the wallet's answer.
 *
 * `resending`: the latest attempt may never have reached the listener and is
 * about to be submitted again. It is the others that have to be ruled out, and
 * the wallet is asked about every other invoice: their proofs may be old.
 */
export async function reviewForward<A extends PaymentAttempt>(
  table: AttemptTable<A>,
  bridge: ResolvedListenerConfig,
  connectionString: string,
  forward: Forward,
  latestAttempt: A,
  resending = false
): Promise<ForwardReview<A>> {
  const latest = { ...latestAttempt }
  const rows = [
    latest,
    ...(await table.findMany({
      where: { ...forward, id: { notIn: [latest.id] } }
    }))
  ].map(row => (row === latest ? latest : { ...row }))
  const hashes = [...new Set(rows.map(row => row.paymentHash))]
  await Promise.all(rows.map(row => readJournal(table, bridge, row)))
  for (const row of rows) {
    const proof = unpaidProof(row)
    if (proof) await store(table, row, { unpaidProof: proof })
  }

  const isOver = (row: PaymentAttempt) =>
    isRuledOut(row) || (resending && row === latest)
  const reviews = await Promise.all(
    hashes.map(async paymentHash => {
      const attempts = rows.filter(row => row.paymentHash === paymentHash)
      const asks =
        !attempts.every(isOver) ||
        (resending
          ? paymentHash !== latest.paymentHash
          : paymentHash === latest.paymentHash && latest.status === 'REJECTED')
      if (!asks) return null
      const lookup = await lookupOutgoingPayment(
        bridge,
        connectionString,
        paymentHash
      )
      if (lookup.outcome !== 'SETTLED') {
        await storeAnswer(table, attempts, lookup)
      }
      return { paymentHash, attempts, lookup }
    })
  )

  let waiting: Extract<ForwardReview<A>, { outcome: 'WAIT' }> | null = null
  for (const review of reviews) {
    if (!review) continue
    const { paymentHash, attempts, lookup } = review
    if (lookup.outcome === 'SETTLED') {
      return {
        outcome: 'SETTLED',
        attempt: rows.find(row => row.paymentHash === paymentHash)!,
        preimage: lookup.preimage,
        feesPaidMsats: lookup.feesPaidMsats
      }
    }
    const held = !attempts.every(isOver)
    if (!held && lookup.outcome !== 'UNCHECKED') continue
    const reason =
      lookup.outcome === 'UNCHECKED'
        ? 'Rejected payment could not be checked with the source wallet'
        : lookup.outcome === 'IN_FLIGHT'
          ? 'Rejected payment is still in flight'
          : 'The source wallet cannot say whether the rejected payment failed'
    // Its code stays, for the journal to improve on. A superseded attempt stays
    // closed: as unknown it could be sent again, to the old destination.
    for (const row of attempts) {
      if (isClosed(row) && !isRuledOut(row) && !isSuperseded(row)) {
        await store(table, row, {
          status: 'UNKNOWN',
          errorMessage: reason,
          resolvedAt: null
        })
      }
    }
    if (!waiting || (held && !waiting.held)) {
      waiting = { outcome: 'WAIT', held, reason, paymentHash, lookup }
    }
  }
  return waiting ?? { outcome: 'RULED_OUT', latest }
}
