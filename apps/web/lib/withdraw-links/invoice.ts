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
 */
export function validateClaimInvoice(
  raw: string,
  amountSats: number,
  now: number = Date.now()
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
  if (invoice.expiresAt - now < MIN_INVOICE_TTL_MS) {
    throw new ClaimRejection(
      'INVOICE_EXPIRED',
      'This invoice has expired or is about to. Create a new one.'
    )
  }
  return { bolt11, paymentHash: invoice.paymentHash }
}
