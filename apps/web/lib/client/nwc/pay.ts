'use client'

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PaymentUnconfirmedError } from './errors'
import { getNwcClient } from './nwc-client'
import { parseDestination, type ParsedDestination } from './parse-destination'
import {
  destinationDigest,
  recordKey,
  resolvePayment,
  saveUnresolvedPayment,
  unresolvedPayments,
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

/**
 * How long after its expiry an invoice can still be paid by a request sent
 * before it. The server waits as long for a cash-out order.
 */
const EXPIRY_MARGIN_MS = 3600_000

/** How far the wallet's clock may be behind ours. */
const CLOCK_SKEW_MS = 60_000

/** Running payments by record: a second call for one joins it. */
const running = new Map<
  string,
  { amountSats: number | null; result: Promise<PayResult> }
>()
/** Who was asked, for this page: a stored record has only the wallet's id. */
const asked = new Map<string, string>()
/** Dates of the failures seen by record: old news for a new attempt. */
const failures = new Map<string, Set<number | undefined>>()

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

/** The one spelling of a destination that payments to it are recorded under. */
export function destinationKey(destination: ParsedDestination): string {
  if (destination.kind === 'invoice') return invoiceId(destination.bolt11)
  if (destination.kind === 'npub') return destination.npub
  return destination.address ?? destination.lnurlpUrl
}

/**
 * Asks the wallet what became of a payment.
 *
 * - `not-paid`: it says that this payment failed; or it knows no such payment,
 *   once it had answered it or once the invoice can no longer be paid. Before
 *   that the request may not have reached it yet.
 * - `unknown`: anything else. `expired` is about the invoice: a payment of it
 *   can still be in flight.
 */
async function lookupPayment(
  nwcString: string,
  payment: UnresolvedPayment
): Promise<PayResult | 'not-paid' | 'unknown'> {
  if (!/^[0-9a-f]{64}$/.test(payment.id)) return 'unknown'
  try {
    const client = await getNwcClient(nwcString)
    const tx = await waitAtMost(
      client.lookupInvoice({ payment_hash: payment.id }),
      LOOKUP_WAIT_MS
    )
    if (tx === TIMED_OUT) return 'unknown'
    const state: string | undefined = tx.state
    if (state === 'failed') {
      const key = recordKey(payment)
      const seen = failures.get(key) ?? new Set()
      // A wallet can answer with an earlier attempt at the same invoice.
      const earlier =
        seen.has(tx.created_at) ||
        tx.created_at * 1000 < payment.sentAt - CLOCK_SKEW_MS
      if (payment.repeated || earlier) return 'unknown'
      failures.set(key, seen.add(tx.created_at))
      return 'not-paid'
    }
    if (
      state === 'pending' ||
      // The invoice itself, when this wallet also issued it.
      (tx.type === 'incoming' && state !== 'settled') ||
      !tx.preimage ||
      bytesToHex(sha256(hexToBytes(tx.preimage))) !== payment.id
    ) {
      return 'unknown'
    }
    return {
      preimage: tx.preimage,
      feesPaidSats: Math.floor((tx.fees_paid ?? 0) / 1000)
    }
  } catch (err) {
    const { Nip47WalletError } = await import('@getalby/sdk')
    const noSuchPayment =
      err instanceof Nip47WalletError && err.code === 'NOT_FOUND'
    const over =
      payment.expiresAt !== null &&
      payment.expiresAt + EXPIRY_MARGIN_MS < Date.now()
    return noSuchPayment && (over || (payment.rejected && !payment.repeated))
      ? 'not-paid'
      : 'unknown'
  }
}

type ReadConnection = (walletId: string) => Promise<string>

async function askAbout(
  payment: UnresolvedPayment,
  connection: ReadConnection
): Promise<PayResult | null> {
  const nwcString =
    asked.get(recordKey(payment)) ??
    (payment.walletId ? await connection(payment.walletId) : null)
  const found = nwcString ? await lookupPayment(nwcString, payment) : 'unknown'
  if (found === 'unknown') throw new PaymentUnconfirmedError(payment.id)
  resolvePayment(payment)
  return found === 'not-paid' ? null : found
}

/**
 * Finds out about a payment without an outcome; never sends one. Resolves with
 * what was paid, or with null once the wallet has ruled the payment out, and
 * then the record is gone. Throws `PaymentUnconfirmedError` until then.
 *
 * `connection` reads the connection of the wallet that was asked to pay.
 */
export async function checkPayment(
  payment: UnresolvedPayment,
  connection: ReadConnection
): Promise<PayResult | null> {
  const current = running.get(recordKey(payment))
  if (!current) return askAbout(payment, connection)
  return current.result.catch(err => {
    if (err instanceof PaymentUnconfirmedError) throw err
    return null
  })
}

export interface PayOptions extends Partial<PaymentContext> {
  /**
   * The user chose to pay although an earlier payment to this destination has
   * no outcome.
   */
  again?: boolean
}

/**
 * Pays an already-decoded bolt11 invoice through the connected NWC wallet.
 * The caller is responsible for confirming the amount with the user before
 * calling this — `pay_invoice` is irrevocable once broadcast.
 *
 * The payment is recorded before the wallet is asked, and the record goes away
 * only with an outcome. While one to the same destination has none, this throws
 * `PaymentUnconfirmedError` and sends nothing, unless `again` is set. The same
 * invoice is looked up first, and sent anew once the wallet has ruled the
 * earlier attempt out.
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
  return startPayment(bolt11, amountSats, options, payment =>
    sendPayment(
      nwcString,
      { invoice: bolt11, amount: amountSats && amountSats * 1000 },
      payment,
      options.again
    )
  )
}

/**
 * Pays an invoice through a WebLN browser extension that is already enabled,
 * under the same record as `payInvoice`. An extension offers no lookup, so
 * without a preimage only the user's own rejection rules the payment out.
 */
export function payWithWebLn(
  webln: { sendPayment(bolt11: string): Promise<{ preimage: string }> },
  bolt11: string,
  options: Omit<PayOptions, 'walletId'>
): Promise<PayResult> {
  return startPayment(bolt11, undefined, options, async payment => {
    const earlier = openPayments(payment)
    if (!options.again && earlier.length > 0) {
      throw new PaymentUnconfirmedError(payment.id)
    }
    const key = recordKey(payment)
    const repeats = earlier.find(p => recordKey(p) === key)
    saveUnresolvedPayment(repeats ? { ...repeats, repeated: true } : payment)
    let cause: unknown
    try {
      const preimage = (await webln.sendPayment(bolt11))?.preimage
      if (preimage) {
        resolvePayment(payment)
        return { preimage, feesPaidSats: 0 }
      }
    } catch (error) {
      if (isWebLnRejection(error)) {
        // It says nothing about the attempts before it.
        if (repeats) saveUnresolvedPayment(repeats)
        else resolvePayment(payment)
        throw error
      }
      cause = error
    }
    throw new PaymentUnconfirmedError(payment.id, { cause })
  })
}

/**
 * The user said no in the extension: its text in Alby, its name in the WebLN
 * libraries. A prompt that was closed is not one: it may have been paying.
 */
const isWebLnRejection = (error: unknown) =>
  error instanceof Error &&
  (error.name === 'RejectionError' || /^user rejected\b/i.test(error.message))

/** Joins the running payment of an invoice, or starts one. */
function startPayment(
  bolt11: string,
  amountSats: number | undefined,
  options: PayOptions,
  send: (payment: UnresolvedPayment) => Promise<PayResult>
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
    sentAt: Date.now()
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
  const result = send(payment).finally(() => running.delete(key))
  running.set(key, { amountSats: payment.amountSats, result })
  return result
}

/** The account's payments without an outcome that a new one could repeat. */
const openPayments = ({ account, id, to }: UnresolvedPayment) =>
  unresolvedPayments(account).filter(p => p.id === id || p.to === to)

async function sendPayment(
  nwcString: string,
  request: { invoice: string; amount: number | undefined },
  payment: UnresolvedPayment,
  again = false
): Promise<PayResult> {
  const { id } = payment
  const key = recordKey(payment)
  const open = () => openPayments(payment)

  for (const earlier of again ? [] : open().filter(p => p.id === id)) {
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
  if (!again && open().length > 0) throw new PaymentUnconfirmedError(id)
  const repeats = open().find(p => recordKey(p) === key)
  let record: UnresolvedPayment = repeats
    ? { ...repeats, rejected: false, repeated: true }
    : payment
  saveUnresolvedPayment(record)
  asked.set(key, nwcString)

  try {
    const res = await client.payInvoice(request)
    resolvePayment(record)
    return {
      preimage: res.preimage,
      feesPaidSats: Math.floor((res.fees_paid ?? 0) / 1000)
    }
  } catch (error) {
    const rejected = error instanceof Nip47WalletError
    if (
      // Raised before the request left: no relay, no common encryption, or not
      // about the request at all.
      !(error instanceof Nip47Error) ||
      error instanceof Nip47NetworkError ||
      error instanceof Nip47UnsupportedEncryptionError ||
      // Refused by the wallet before it sent anything.
      (rejected && isPreFlightCode(error.code))
    ) {
      // It says nothing about the attempts before it.
      if (repeats) saveUnresolvedPayment(repeats)
      else resolvePayment(record)
      throw error
    }
    if (rejected && !repeats) {
      record = { ...record, rejected: true }
      saveUnresolvedPayment(record)
    }
    const found = await lookupPayment(nwcString, record)
    if (found === 'unknown') {
      throw new PaymentUnconfirmedError(id, { cause: error })
    }
    resolvePayment(record)
    if (found === 'not-paid') throw error
    return found
  }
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
