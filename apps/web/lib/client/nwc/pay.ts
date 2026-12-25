'use client'

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PaymentUnconfirmedError } from './errors'
import { getNwcClient } from './nwc-client'
import { parseDestination, type ParsedDestination } from './parse-destination'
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

/** Payments without an outcome, by invoice: who was asked and what came back. */
const unconfirmed = new Map<
  string,
  { nwcString: string; error: unknown; rejected: boolean }
>()

/**
 * - `not-paid`: the wallet rules the payment out.
 * - `no-evidence`: the wallet answered, but not about this payment.
 * - `unknown`: in flight, or the wallet could not be asked.
 *
 * The same rules as the server's `lookupOutgoingPayment`.
 */
async function lookupPayment(
  nwcString: string,
  bolt11: string
): Promise<PayResult | 'not-paid' | 'no-evidence' | 'unknown'> {
  try {
    const invoice = parseDestination(bolt11)
    const hash = invoice.kind === 'invoice' ? invoice.paymentHash : null
    if (!hash) return 'unknown'
    const client = await getNwcClient(nwcString)
    const tx = await waitAtMost(
      client.lookupInvoice({ payment_hash: hash }),
      LOOKUP_WAIT_MS
    )
    if (tx === TIMED_OUT) return 'unknown'
    const state: string | undefined = tx.state
    if (state === 'failed' || state === 'expired') return 'not-paid'
    // The invoice itself, when this wallet also issued it.
    if (tx.type === 'incoming' && state !== 'settled') {
      return state === 'accepted' ? 'unknown' : 'no-evidence'
    }
    if (
      state === 'pending' ||
      !tx.preimage ||
      bytesToHex(sha256(hexToBytes(tx.preimage))) !== hash.toLowerCase()
    ) {
      return 'unknown'
    }
    return {
      preimage: tx.preimage,
      feesPaidSats: Math.floor((tx.fees_paid ?? 0) / 1000)
    }
  } catch (err) {
    const { Nip47WalletError } = await import('@getalby/sdk')
    if (
      !(err instanceof Nip47WalletError) ||
      err.code === 'RATE_LIMITED' ||
      err.code === 'INTERNAL'
    ) {
      return 'unknown'
    }
    return err.code === 'NOT_FOUND' ? 'not-paid' : 'no-evidence'
  }
}

/**
 * Pays an already-decoded bolt11 invoice through the connected NWC wallet.
 * The caller is responsible for confirming the amount with the user before
 * calling this — `pay_invoice` is irrevocable once broadcast.
 *
 * When the wallet does not say what became of the payment, it is looked up by
 * its hash. Without proof either way this throws `PaymentUnconfirmedError`, and
 * the next call for that invoice looks the payment up again: it is sent anew
 * only once the wallet has ruled the earlier attempt out.
 *
 * Note: this resolves only when the wallet returns the `pay_invoice` response,
 * which some wallets (LNCurl/Alby) deliver slowly or drop. Callers that need
 * resilient "did it settle?" UX should ALSO watch the balance out-of-band — see
 * `WalletActions`, which races this against the server balance endpoint.
 */
export async function payInvoice(
  nwcString: string,
  bolt11: string,
  amountSats?: number
): Promise<PayResult> {
  let attempt = unconfirmed.get(bolt11)
  if (!attempt) {
    const client = await getNwcClient(nwcString)
    try {
      const res = await client.payInvoice({
        invoice: bolt11,
        amount: amountSats !== undefined ? amountSats * 1000 : undefined
      })
      return {
        preimage: res.preimage,
        feesPaidSats: Math.floor((res.fees_paid ?? 0) / 1000)
      }
    } catch (error) {
      const { Nip47NetworkError, Nip47WalletError } =
        await import('@getalby/sdk')
      // No relay was reached, or the wallet refused before sending anything.
      if (error instanceof Nip47NetworkError) throw error
      const rejected = error instanceof Nip47WalletError
      if (rejected && isPreFlightCode(error.code)) {
        throw error
      }
      attempt = { nwcString, error, rejected }
      unconfirmed.set(bolt11, attempt)
    }
  }

  const found = await lookupPayment(attempt.nwcString, bolt11)
  if (typeof found === 'object') {
    unconfirmed.delete(bolt11)
    return found
  }
  // The wallet's own rejection stands unless the lookup contradicts it.
  if (found === 'not-paid' || (attempt.rejected && found === 'no-evidence')) {
    unconfirmed.delete(bolt11)
    throw attempt.error
  }
  throw new PaymentUnconfirmedError(bolt11, { cause: attempt.error })
}

/**
 * Resolves a LUD-16 / LNURL-pay destination to a bolt11 invoice for the
 * requested amount, then pays it. Returns the preimage on success.
 */
export async function payLnurl(
  nwcString: string,
  destination: { lnurlpUrl: string; address?: string | null },
  amountSats: number,
  comment?: string
): Promise<PayResult> {
  const invoice = await requestLnurlInvoice(
    destination.lnurlpUrl,
    amountSats,
    comment
  )
  return payInvoice(nwcString, invoice.paymentRequest)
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
  quote: PaymentQuote
): Promise<PayResult> {
  return payInvoice(nwcString, quote.paymentRequest, quote.payAmountSats)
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
