'use client'

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import { InvoicePaidError, PaymentUnconfirmedError } from './errors'
import { getNwcClient } from './nwc-client'
import { parseDestination, type ParsedDestination } from './parse-destination'
import {
  closePayment,
  destinationDigest,
  isOver,
  paymentMade,
  readPayment,
  recordKey,
  saveUnresolvedPayment,
  unresolvedPayments,
  wasInvoicePaid,
  type PaymentContext,
  type UnresolvedPayment
} from './unresolved-payments'
import { requestLnurlInvoice } from '@/lib/client/lnurl-invoice'
import {
  isPreFlightCode,
  TIMED_OUT,
  waitAtMost
} from '@/lib/wallet/payment-outcome'

export interface PayResult {
  preimage: string
  feesPaidSats: number
}

/**
 * Alby Hub refuses an invoice for ten seconds after a failure of it, before it
 * makes a payment, and only says so in words: `SendPaymentSync` in its
 * transactions/transactions_service.go, since v1.24.11. With any other words
 * the attempt stays open until a lookup settles it.
 */
const isTooSoon = ({ code, message }: { code: string; message: string }) =>
  code === 'INTERNAL' &&
  message === 'this payment failed recently, please try again in a few seconds'

/** An invoice that was paid by a payment whose receipt is not at hand. */
const PAID_BEFORE: PayResult = { preimage: '', feesPaidSats: 0 }

export interface PaymentQuote {
  paymentRequest: string
  amountSats: number
  payAmountSats?: number
  expiresAt: number | null
  feeSats: number | null
  feeQuoteStatus: 'unavailable'
  feeQuoteMessage: string
  /** LUD-12 comment embedded in this invoice. Null when none was sent. */
  comment: string | null
}

export type PaymentInputErrorCode =
  'amountRequired' | 'zeroAmountInvoice' | 'npubUnsupported'

/** Bad pay/quote input. `code` lets the wallet localize the message. */
export class PaymentInputError extends Error {
  constructor(
    readonly code: PaymentInputErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'PaymentInputError'
  }
}

const NWC_FEE_QUOTE_UNAVAILABLE =
  'NWC returns routing fees only after pay_invoice settles.'

/** How long a payment lookup may keep the user waiting. */
const LOOKUP_WAIT_MS = 10_000

/** Running payments by record: a second call for one joins it. */
const running = new Map<
  string,
  { amountSats: number | null; result: Promise<PayResult> }
>()
/** Who was asked, for this page: a stored record has only the wallet's id. */
const asked = new Map<string, string>()

function readInvoice(bolt11: string) {
  try {
    const parsed = parseDestination(bolt11)
    return parsed.kind === 'invoice' ? parsed : null
  } catch {
    return null
  }
}

const invoiceId = (bolt11: string) =>
  (readInvoice(bolt11)?.paymentHash ?? bolt11).toLowerCase()

/**
 * The one spelling of a destination that payments to it are recorded under. A
 * Lightning Address and an LNURL of the same service count as two: only the
 * service knows that they are one.
 */
export function destinationKey(destination: ParsedDestination): string {
  if (destination.kind === 'invoice') return invoiceId(destination.bolt11)
  if (destination.kind === 'npub') return destination.npub
  return destination.address ?? destination.lnurlpUrl
}

/** A payment hash or a preimage, in hex. */
function is32Bytes(hex: unknown): hex is string {
  try {
    return hexToBytes(hex as string).length === 32
  } catch {
    return false
  }
}

/** Whether `preimage` is the receipt of the payment `id`. */
function provesPayment(preimage: unknown, id: string): preimage is string {
  if (!is32Bytes(preimage)) return false
  // An invoice that could not be read has no hash to compare with.
  return !is32Bytes(id) || bytesToHex(sha256(hexToBytes(preimage))) === id
}

type WalletAnswer =
  | { state: 'paid'; result: PayResult }
  | { state: 'failed'; at: number | null }
  | { state: 'not-found' | 'unknown' }

/**
 * Asks the wallet what became of a payment. `expired` is about the invoice: a
 * payment of it can still be in flight.
 */
export async function lookupPayment(
  nwcString: string,
  id: string
): Promise<WalletAnswer> {
  if (!is32Bytes(id)) return { state: 'unknown' }
  try {
    const client = await getNwcClient(nwcString)
    const tx = await waitAtMost(
      client.lookupInvoice({ payment_hash: id }),
      LOOKUP_WAIT_MS
    )
    if (tx === TIMED_OUT) return { state: 'unknown' }
    const state: string | undefined = tx.state
    if (state === 'failed') {
      return tx.payment_hash?.toLowerCase() === id
        ? { state, at: tx.created_at ?? null }
        : { state: 'unknown' }
    }
    if (
      state === 'pending' ||
      // The invoice itself, when this wallet also issued it.
      (tx.type === 'incoming' && state !== 'settled') ||
      !provesPayment(tx.preimage, id)
    ) {
      return { state: 'unknown' }
    }
    return {
      state: 'paid',
      result: {
        preimage: tx.preimage,
        feesPaidSats: Math.floor((tx.fees_paid ?? 0) / 1000)
      }
    }
  } catch (err) {
    const { Nip47WalletError } = await import('@getalby/sdk')
    return err instanceof Nip47WalletError && err.code === 'NOT_FOUND'
      ? { state: 'not-found' }
      : { state: 'unknown' }
  }
}

/**
 * Whether the wallet's answer speaks for every open attempt of a payment. It
 * was asked when the payment was on record as `before`.
 */
function rulesOut(
  { attempts, failures }: UnresolvedPayment,
  answer: WalletAnswer,
  before: UnresolvedPayment,
  wasOver: boolean
): boolean {
  // It may have answered before a later attempt, or rejection, reached it.
  if (!attempts.every(a => before.attempts.includes(a))) return false
  if (answer.state === 'failed') {
    // One failure is about one attempt, and only when it is news.
    return (
      attempts.length === 1 &&
      !failures.includes(null) &&
      (answer.at === null
        ? failures.length === 0
        : !failures.includes(answer.at))
    )
  }
  return (
    answer.state === 'not-found' &&
    // A request without an answer may not have reached the wallet yet.
    (wasOver || attempts.every(a => before.rejected.includes(a)))
  )
}

/**
 * Asks the wallet and applies its answer to the record as it is by then: while
 * we waited, another tab may have sent the payment again. Returns what was
 * paid, or null when it was not; throws `PaymentUnconfirmedError` when nobody
 * can tell.
 */
async function settle(
  nwcString: string | null,
  payment: UnresolvedPayment,
  cause?: unknown
): Promise<PayResult | null> {
  const before = readPayment(payment)
  const wasOver = !!before && isOver(before)
  const answer: WalletAnswer = nwcString
    ? await lookupPayment(nwcString, payment.id)
    : { state: 'unknown' }
  if (answer.state === 'paid') {
    paymentMade(payment)
    return answer.result
  }
  const current = readPayment(payment)
  if (
    !before ||
    !current?.attempts.length ||
    !rulesOut(current, answer, before, wasOver)
  ) {
    throw new PaymentUnconfirmedError(payment.id, { cause })
  }
  closePayment(current, answer.state === 'failed' ? answer.at : undefined)
  return null
}

type ReadConnection = (walletId: string) => Promise<string>

async function askAbout(
  payment: UnresolvedPayment,
  connection: ReadConnection
): Promise<PayResult | null> {
  const nwcString =
    asked.get(recordKey(payment)) ??
    (payment.walletId ? await connection(payment.walletId) : null)
  return settle(nwcString, payment)
}

/**
 * Finds out about a payment without an outcome; never sends one. Resolves with
 * what was paid, without a preimage when only this browser remembers it, or
 * with null once the wallet has ruled the payment out. Throws
 * `PaymentUnconfirmedError` until then.
 *
 * `connection` reads the connection of the wallet that was asked to pay.
 */
export async function checkPayment(
  payment: UnresolvedPayment,
  connection: ReadConnection
): Promise<PayResult | null> {
  const found = await findOut(payment, connection).catch(err => {
    if (wasInvoicePaid(payment.id)) return null
    throw err
  })
  if (found || !wasInvoicePaid(payment.id)) return found
  paymentMade(payment)
  return PAID_BEFORE
}

async function findOut(
  payment: UnresolvedPayment,
  connection: ReadConnection
): Promise<PayResult | null> {
  const current = running.get(recordKey(payment))
  if (!current) return askAbout(payment, connection)
  return current.result.catch(err => {
    if (err instanceof PaymentUnconfirmedError) throw err
    // It was a repeat, and says nothing of the attempts before it.
    if (readPayment(payment)?.attempts.length) {
      throw new PaymentUnconfirmedError(payment.id, { cause: err })
    }
    return null
  })
}

export interface PayOptions extends Partial<PaymentContext> {
  /**
   * The attempts without an outcome that the user was warned of, and chose to
   * pay all the same.
   */
  again?: string[]
}

/**
 * Pays an already-decoded bolt11 invoice through the connected NWC wallet.
 * The caller is responsible for confirming the amount with the user before
 * calling this — `pay_invoice` is irrevocable once broadcast.
 *
 * The payment is recorded before the wallet is asked, and the record goes away
 * only with an outcome. While one to the same destination has none, this throws
 * `PaymentUnconfirmedError` and sends nothing, unless `again` names it. The same
 * invoice is looked up first, and sent anew once the wallet has ruled the
 * earlier attempt out.
 *
 * An invoice that was paid from this browser is not sent again, whatever the
 * wallet says of it: this throws `InvoicePaidError`. Only for an order is the
 * wallet asked first, since its provider may still need the preimage.
 *
 * Note: this resolves only when the wallet returns the `pay_invoice` response,
 * which some wallets (LNCurl/Alby) deliver slowly or drop. Callers that need
 * resilient "did it settle?" UX should ALSO watch the balance out-of-band — see
 * `WalletActions`, which races this against the server balance endpoint.
 */
export function payInvoice(
  nwcString: string,
  bolt11: string,
  amountSats?: number,
  options: PayOptions = {}
): Promise<PayResult> {
  return startPayment(
    bolt11,
    amountSats,
    options,
    payment =>
      sendPayment(
        nwcString,
        { invoice: bolt11, amount: amountSats && amountSats * 1000 },
        payment,
        options.again
      ),
    nwcString
  )
}

/**
 * Pays an invoice through a WebLN browser extension that is already enabled,
 * under the same record as `payInvoice`. An extension offers no lookup, and no
 * error of it is proof: Alby says "User rejected" also when its prompt is
 * canceled after a payment that failed or timed out.
 */
export function payWithWebLn(
  webln: { sendPayment(bolt11: string): Promise<{ preimage: string }> },
  bolt11: string,
  options: Omit<PayOptions, 'walletId'>
): Promise<PayResult> {
  return startPayment(bolt11, undefined, options, async payment => {
    const { id } = payment
    if (wasInvoicePaid(id) || openPayments(payment, options.again).length > 0) {
      throw new PaymentUnconfirmedError(id)
    }
    beginAttempt(payment)
    let cause: unknown
    try {
      const preimage = (await webln.sendPayment(bolt11))?.preimage
      if (provesPayment(preimage, id)) {
        paymentMade(payment)
        return { preimage, feesPaidSats: 0 }
      }
    } catch (error) {
      cause = error
    }
    throw new PaymentUnconfirmedError(id, { cause })
  })
}

/** Joins the running payment of an invoice, or starts one. */
function startPayment(
  bolt11: string,
  amountSats: number | undefined,
  options: PayOptions,
  send: (payment: UnresolvedPayment) => Promise<PayResult>,
  /** The wallet that can be asked about it; an extension cannot. */
  nwcString?: string
): Promise<PayResult> {
  const invoice = readInvoice(bolt11)
  const id = invoiceId(bolt11)
  const payment: UnresolvedPayment = {
    id,
    account: options.account ?? '',
    to: destinationDigest(options.destination ?? id),
    walletId: options.walletId ?? null,
    ...(options.orderId && { orderId: options.orderId }),
    amountSats: amountSats ?? invoice?.amountSats ?? null,
    expiresAt: invoice?.expiresAt ?? null,
    sentAt: Date.now(),
    attempts: [],
    rejected: [],
    failures: []
  }
  const key = recordKey(payment)
  // Whichever wallet pays it: one payment per invoice at a time.
  const current = [...running].find(([other]) =>
    other.startsWith(`${payment.account}:${id}:`)
  )?.[1]
  if (current) {
    return current.amountSats === payment.amountSats
      ? current.result
      : Promise.reject(new PaymentUnconfirmedError(id))
  }
  const result = send(payment)
    .catch(async err => {
      if (!wasInvoicePaid(id)) throw err
      const answer =
        nwcString && options.orderId && (await lookupPayment(nwcString, id))
      if (answer && answer.state === 'paid') return answer.result
      throw new InvoicePaidError()
    })
    .finally(() => running.delete(key))
  running.set(key, { amountSats: payment.amountSats, result })
  return result
}

/**
 * The account's payments without an outcome that a new one could repeat, other
 * than those the user was `warned` of.
 */
const openPayments = (
  { account, id, to }: UnresolvedPayment,
  warned: string[] = []
) =>
  unresolvedPayments(account).filter(
    p =>
      (p.id === id || (p.to === to && !p.passed)) &&
      p.attempts.some(a => !warned.includes(a))
  )

/** Puts a new attempt on record, next to those before it. */
function beginAttempt(payment: UnresolvedPayment): string {
  const before = readPayment(payment)
  const attempt = bytesToHex(randomBytes(8))
  saveUnresolvedPayment({
    ...payment,
    // Not when it was asked for: a lookup, or a sleeping device, came between.
    sentAt: Date.now(),
    attempts: [...(before?.attempts ?? []), attempt],
    rejected: before?.rejected ?? [],
    failures: before?.failures ?? []
  })
  return attempt
}

/** Takes back an attempt that was never sent. It says nothing of the others. */
function withdrawAttempt(payment: UnresolvedPayment, attempt: string): void {
  const current = readPayment(payment)
  if (!current) return
  const attempts = current.attempts.filter(a => a !== attempt)
  if (attempts.length > 0) saveUnresolvedPayment({ ...current, attempts })
  else closePayment(current)
}

async function sendPayment(
  nwcString: string,
  request: { invoice: string; amount: number | undefined },
  payment: UnresolvedPayment,
  again?: string[]
): Promise<PayResult> {
  const { id } = payment
  const open = () => openPayments(payment, again)

  for (const earlier of open().filter(p => p.id === id)) {
    if (earlier.amountSats !== payment.amountSats) break
    const found = await askAbout(earlier, async walletId => {
      if (walletId !== payment.walletId) throw new PaymentUnconfirmedError(id)
      return nwcString
    })
    if (found) return found
  }

  const client = await getNwcClient(nwcString)
  const {
    Nip47Error,
    Nip47NetworkError,
    Nip47UnsupportedEncryptionError,
    Nip47WalletError
  } = await import('@getalby/sdk')
  // Nothing is awaited from here to the record: another tab may have paid.
  if (wasInvoicePaid(id) || open().length > 0)
    throw new PaymentUnconfirmedError(id)
  const attempt = beginAttempt(payment)
  asked.set(recordKey(payment), nwcString)

  let cause: unknown = new Error('The wallet gave no proof of the payment')
  try {
    const res = await client.payInvoice(request)
    if (provesPayment(res?.preimage, id)) {
      paymentMade(payment)
      return {
        preimage: res.preimage,
        feesPaidSats: Math.floor((res.fees_paid ?? 0) / 1000)
      }
    }
  } catch (error) {
    const rejected = error instanceof Nip47WalletError
    const tooSoon = rejected && isTooSoon(error)
    if (
      // Raised before the request left: no relay, no common encryption, or not
      // about the request at all.
      !(error instanceof Nip47Error) ||
      error instanceof Nip47NetworkError ||
      error instanceof Nip47UnsupportedEncryptionError ||
      // Refused by the wallet before it sent anything.
      (rejected && isPreFlightCode(error.code)) ||
      tooSoon
    ) {
      withdrawAttempt(payment, attempt)
      // It calls the invoice failed, and another attempt may still pay it.
      if (tooSoon && unresolvedPayments(payment.account).some(p => p.id === id))
        throw new PaymentUnconfirmedError(id, { cause: error })
      throw error
    }
    const current = rejected && readPayment(payment)
    if (current) {
      saveUnresolvedPayment({
        ...current,
        rejected: [...current.rejected, attempt]
      })
    }
    cause = error
  }
  const found = await settle(nwcString, payment, cause)
  if (!found) throw cause
  return found
}

/**
 * Resolves a LUD-16 / LNURL-pay destination to a bolt11 invoice for the
 * requested amount, then pays it. Returns the preimage on success.
 */
export async function payLnurl(
  nwcString: string,
  destination: { lnurlpUrl: string; address?: string | null },
  amountSats: number,
  comment?: string,
  options?: PayOptions
): Promise<PayResult> {
  const invoice = await requestLnurlInvoice(
    destination.lnurlpUrl,
    amountSats,
    comment
  )
  return payInvoice(nwcString, invoice.paymentRequest, undefined, options)
}

/**
 * Prepares the payment request that will be sent to the wallet without
 * broadcasting a payment. NWC has no standard route-fee dry-run; the exact
 * fee is still returned by `pay_invoice` after settlement.
 */
export async function quotePayment(
  destination: ParsedDestination,
  amountSats: number | null,
  comment?: string
): Promise<PaymentQuote> {
  if (destination.kind === 'invoice') {
    if (
      destination.amountSats === null &&
      (amountSats === null || amountSats <= 0)
    ) {
      throw new PaymentInputError(
        'zeroAmountInvoice',
        'Enter an amount for this zero-amount invoice'
      )
    }
    const amount = destination.amountSats ?? amountSats ?? 0
    return {
      paymentRequest: destination.bolt11,
      amountSats: amount,
      payAmountSats: destination.amountSats === null ? amount : undefined,
      expiresAt: destination.expiresAt,
      feeSats: null,
      feeQuoteStatus: 'unavailable',
      feeQuoteMessage: NWC_FEE_QUOTE_UNAVAILABLE,
      comment: null
    }
  }

  if (destination.kind === 'lnurl-pay') {
    if (amountSats === null || amountSats <= 0)
      throw new PaymentInputError('amountRequired', 'Enter an amount')
    const invoice = await requestLnurlInvoice(
      destination.lnurlpUrl,
      amountSats,
      comment
    )
    const decoded = parseDestination(invoice.paymentRequest)
    const expiresAt = decoded.kind === 'invoice' ? decoded.expiresAt : null

    return {
      paymentRequest: invoice.paymentRequest,
      amountSats,
      expiresAt,
      feeSats: null,
      feeQuoteStatus: 'unavailable',
      feeQuoteMessage: NWC_FEE_QUOTE_UNAVAILABLE,
      comment: invoice.comment
    }
  }

  throw new PaymentInputError(
    'npubUnsupported',
    'Zaps to npubs are not supported yet'
  )
}

export async function payQuotedInvoice(
  nwcString: string,
  quote: PaymentQuote,
  options?: PayOptions
): Promise<PayResult> {
  return payInvoice(
    nwcString,
    quote.paymentRequest,
    quote.payAmountSats,
    options
  )
}

/**
 * Dispatches based on destination kind. Throws for `npub` (not yet wired).
 */
export async function pay(
  nwcString: string,
  destination: ParsedDestination,
  amountSats: number | null,
  comment?: string
): Promise<PayResult> {
  if (destination.kind === 'invoice') {
    if (
      destination.amountSats === null &&
      (amountSats === null || amountSats <= 0)
    ) {
      throw new PaymentInputError(
        'zeroAmountInvoice',
        'Enter an amount for this zero-amount invoice'
      )
    }
    const amt = destination.amountSats ?? amountSats ?? 0
    return payInvoice(
      nwcString,
      destination.bolt11,
      destination.amountSats ? undefined : amt
    )
  }

  if (destination.kind === 'lnurl-pay') {
    if (amountSats === null || amountSats <= 0)
      throw new PaymentInputError('amountRequired', 'Enter an amount')
    return payLnurl(
      nwcString,
      {
        lnurlpUrl: destination.lnurlpUrl,
        address: 'address' in destination ? destination.address : null
      },
      amountSats,
      comment
    )
  }

  throw new PaymentInputError(
    'npubUnsupported',
    'Zaps to npubs are not supported yet'
  )
}
