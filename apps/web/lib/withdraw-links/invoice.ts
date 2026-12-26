import { parseExactPaymentInvoice } from '@/lib/invoice-utils'
import { ApiError } from '@/types/server/errors'

/**
 * Why a claim was refused. Every one of these leaves the link untouched, so
 * the holder can try again with something valid.
 */
export type ClaimRejectionCode =
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'ALREADY_CLAIMED'
  | 'REVOKED'
  | 'INVALID_INVOICE'
  | 'WRONG_AMOUNT'
  | 'WRONG_NETWORK'
  | 'INVOICE_EXPIRED'
  | 'INVOICE_ALREADY_USED'
  | 'SAME_WALLET'
  | 'DESTINATION_FAILED'
  | 'UNAVAILABLE'

const STATUS: Record<ClaimRejectionCode, number> = {
  NOT_FOUND: 404,
  EXPIRED: 410,
  REVOKED: 410,
  ALREADY_CLAIMED: 409,
  INVOICE_ALREADY_USED: 409,
  INVALID_INVOICE: 400,
  WRONG_AMOUNT: 400,
  WRONG_NETWORK: 400,
  INVOICE_EXPIRED: 400,
  SAME_WALLET: 400,
  DESTINATION_FAILED: 422,
  // Not 503: an empty or offline source wallet is the creator's problem, not
  // an outage of ours worth paging on (5xx goes to Sentry).
  UNAVAILABLE: 409
}

/** An ApiError, so route handlers map it to its HTTP status as-is. */
export class ClaimRejection extends ApiError {
  constructor(
    readonly reason: ClaimRejectionCode,
    message: string
  ) {
    super(message, { statusCode: STATUS[reason], code: reason })
  }
}

/** An invoice must stay payable while we route it. */
export const MIN_INVOICE_TTL_MS = 30_000
/**
 * …and must not stay payable for much longer than wallets ask by default: a
 * payment that fails keeps the link from being claimed again until its invoice
 * has expired. The longest default known is 7 days (Core Lightning).
 */
export const MAX_INVOICE_TTL_MS = 8 * 24 * 3_600_000

/**
 * The longest final timeout an invoice may ask for, in blocks. A reported
 * failure is believed later the longer it is (`failureIsFinal`), so this bounds
 * that wait to three days. Known requests, all below it: 18 (BOLT-11's
 * default, Core Lightning), 30 (Eclair), 42 (LDK), 80 (LND), 144 (Phoenix),
 * 147 (Electrum).
 */
export const MAX_FINAL_CLTV_BLOCKS = 288

export interface ClaimInvoice {
  bolt11: string
  paymentHash: string
}

/** Mainnet only in production; test networks are fine for local/regtest dev. */
function networkAllowed(bolt11: string): boolean {
  // The network is followed by the amount or by the `1` separator: a digit
  // either way, so signet (`lntbs`) is not taken for testnet (`lntb`).
  if (/^lnbc\d/.test(bolt11)) return true
  return process.env.NODE_ENV !== 'production' && /^ln(bcrt|tb)\d/.test(bolt11)
}

/**
 * Checks everything we can before the claim gate, so a bad invoice never
 * consumes the link: signature, exact amount, network, remaining lifetime.
 * Hold invoices can't be told apart from ordinary ones; the state machine
 * (PENDING until proven) is what makes them harmless.
 *
 * `repeatOf` is the payment hash of the claim already on the row. An invoice
 * with that hash is a retry: it is answered from the row and never paid, so
 * how long it has left to live does not matter. Without the exemption a
 * wallet retrying after the invoice ran out is told `INVOICE_EXPIRED` about a
 * link that was in fact paid.
 */
export function validateClaimInvoice(
  raw: string,
  amountSats: number,
  {
    now = Date.now(),
    repeatOf
  }: { now?: number; repeatOf?: string | null } = {}
): ClaimInvoice {
  const bolt11 = raw
    .trim()
    .replace(/^lightning:/i, '')
    .toLowerCase()
  if (!networkAllowed(bolt11)) {
    throw new ClaimRejection(
      'WRONG_NETWORK',
      'This invoice is not for Bitcoin mainnet.'
    )
  }
  let invoice: ReturnType<typeof parseExactPaymentInvoice>
  try {
    invoice = parseExactPaymentInvoice(bolt11)
  } catch {
    throw new ClaimRejection(
      'INVALID_INVOICE',
      'This is not a valid Lightning invoice with an amount.'
    )
  }
  if (invoice.amountMsats !== amountSats * 1000) {
    throw new ClaimRejection(
      'WRONG_AMOUNT',
      `The invoice must be for exactly ${amountSats} sats.`
    )
  }
  if (
    invoice.paymentHash !== repeatOf &&
    invoice.expiresAt - now < MIN_INVOICE_TTL_MS
  ) {
    throw new ClaimRejection(
      'INVOICE_EXPIRED',
      'This invoice has expired or is about to. Create a new one.'
    )
  }
  if (
    invoice.paymentHash !== repeatOf &&
    invoice.expiresAt - now > MAX_INVOICE_TTL_MS
  ) {
    throw new ClaimRejection(
      'INVALID_INVOICE',
      'This invoice stays valid for too long. Create one that expires within a week.'
    )
  }
  if (
    invoice.paymentHash !== repeatOf &&
    // Not `>`: a field too long to read as a number is NaN, and has to fail.
    !(invoice.minFinalCltvBlocks <= MAX_FINAL_CLTV_BLOCKS)
  ) {
    throw new ClaimRejection(
      'INVALID_INVOICE',
      'This invoice asks for too long a settlement time. Create one with another wallet.'
    )
  }
  return { bolt11, paymentHash: invoice.paymentHash }
}
