import { decode } from 'light-bolt11-decoder'
import { recoverInvoiceNodeKey } from '@/lib/invoice-signature'
import { CARD_MIN_WITHDRAWABLE_MSATS } from '@/lib/validation/schemas'

/**
 * Metadata shape stored on the `Invoice.metadata` JSON column.
 * Different purposes carry different fields; keep them optional.
 */
export interface InvoiceMetadata {
  /** Recipient username for LUD-16 and registration invoices. */
  username?: string
  /** LUD-12 comment sent by the payer, if any. */
  comment?: string
  [key: string]: unknown
}

/**
 * Extracts the payment hash (hex) from a bolt11 invoice string.
 * Returns `null` if the invoice cannot be decoded or the field is missing.
 */
export function extractPaymentHash(bolt11: string): string | null {
  try {
    const decoded = decode(bolt11)
    const section = decoded.sections.find(s => s.name === 'payment_hash')
    if (!section || !('value' in section)) return null
    return section.value as string
  } catch {
    return null
  }
}

/**
 * Extracts the amount from a bolt11 invoice, in satoshis. Returns `null` for a
 * zero-amount invoice or anything that can't be decoded.
 */
export function extractAmountSats(bolt11: string): number | null {
  try {
    const decoded = decode(bolt11)
    const section = decoded.sections.find(s => s.name === 'amount')
    if (!section || !('value' in section)) return null
    const msats = Number(section.value)
    if (!Number.isFinite(msats) || msats <= 0) return null
    return Math.floor(msats / 1000)
  } catch {
    return null
  }
}

/** Exact amount/hash/expiry validation shared by deferred proxy forwarding. */
export function parseExactPaymentInvoice(bolt11: string): {
  paymentHash: string
  amountMsats: number
  expiresAt: number
  descriptionHash: string | null
  /**
   * Blocks the last hop may take to settle. BOLT-11's default is 18. When the
   * invoice names several, wallets disagree on which counts: the longest.
   */
  minFinalCltvBlocks: number
} {
  let decoded: ReturnType<typeof decode>
  try {
    // light-bolt11-decoder checks the checksum and reads the fields; the
    // signature and the optional payee binding are checked by the recovery.
    recoverInvoiceNodeKey(bolt11)
    decoded = decode(bolt11)
  } catch {
    throw new Error('Invalid Lightning invoice')
  }
  const field = (name: string): unknown => {
    const section = decoded.sections.find(s => s.name === name)
    return section && 'value' in section ? section.value : undefined
  }
  const hex = (name: string) => {
    const value = field(name)
    return typeof value === 'string' ? value.toLowerCase() : null
  }
  const amountMsats = Number(field('amount'))
  const paymentHash = hex('payment_hash') ?? ''
  // The first of a repeated field, as LND and Core Lightning read it.
  const descriptionHash = hex('description_hash')
  if (!Number.isSafeInteger(amountMsats) || amountMsats <= 0) {
    throw new Error('Lightning invoice must contain a positive exact amount')
  }
  if (!/^[0-9a-f]{64}$/.test(paymentHash)) {
    throw new Error('Lightning invoice payment hash is missing or invalid')
  }
  // An invoice without an expiry field has no deadline here and is refused,
  // and so is a deadline past the last instant a Date can hold (8.64e15 ms):
  // every caller stores or prints it as one.
  const expiresAt =
    (Number(field('timestamp')) + Number(field('expiry'))) * 1000
  if (!Number.isFinite(expiresAt) || expiresAt > 8.64e15) {
    throw new Error('Lightning invoice expiry is missing or invalid')
  }
  return {
    paymentHash,
    amountMsats,
    expiresAt,
    descriptionHash,
    minFinalCltvBlocks: Math.max(
      18,
      ...decoded.sections
        .filter(s => s.name === 'min_final_cltv_expiry')
        .map(s => Number(s.value))
    )
  }
}

export interface CardPaymentInvoice {
  bolt11: string
  paymentHash: string
  amountMsats: number
  amountSats: number
  expiresAt: number
}

/** Carries the already-decoded invoice so an exact retry can reconcile it. */
export class ExpiredCardPaymentInvoiceError extends Error {
  constructor(public readonly invoice: CardPaymentInvoice) {
    super('Lightning invoice has expired')
    this.name = 'ExpiredCardPaymentInvoiceError'
  }
}

/**
 * Strict, single-pass validation for the irrevocable BoltCard payment path.
 * Malformed and expired invoices fail here, before the SUN counter is
 * consumed. Spend size is not capped: the bound wallet accepts or rejects
 * the invoice from its balance and `pay_invoice` policy.
 */
export function parseCardPaymentInvoice(
  bolt11: string,
  nowMs = Date.now()
): CardPaymentInvoice {
  let decoded: ReturnType<typeof decode>
  try {
    decoded = decode(bolt11)
  } catch {
    throw new Error('Invalid Lightning invoice')
  }

  const amountSection = decoded.sections.find(
    section => section.name === 'amount'
  )
  const hashSection = decoded.sections.find(
    section => section.name === 'payment_hash'
  )
  const timestampSection = decoded.sections.find(
    section => section.name === 'timestamp'
  )

  const amountMsats =
    amountSection && 'value' in amountSection
      ? Number(amountSection.value)
      : Number.NaN
  if (
    !Number.isSafeInteger(amountMsats) ||
    amountMsats < CARD_MIN_WITHDRAWABLE_MSATS
  ) {
    throw new Error(
      `Invoice amount must be a positive integer of at least ${CARD_MIN_WITHDRAWABLE_MSATS} msat`
    )
  }

  const paymentHash =
    hashSection &&
    'value' in hashSection &&
    typeof hashSection.value === 'string'
      ? hashSection.value.toLowerCase()
      : ''
  if (!/^[0-9a-f]{64}$/.test(paymentHash)) {
    throw new Error('Invoice payment hash is missing or invalid')
  }

  const timestamp =
    timestampSection && 'value' in timestampSection
      ? Number(timestampSection.value)
      : Number.NaN
  if (!Number.isFinite(timestamp)) {
    throw new Error('Invoice timestamp is missing or invalid')
  }
  // light-bolt11-decoder exposes `expiry` as the tag's *duration* in seconds,
  // not as an absolute timestamp, so it must be added to the invoice
  // timestamp. When the optional tag is absent BOLT-11's default lifetime is
  // one hour.
  const expirySeconds =
    typeof decoded.expiry === 'number' && Number.isFinite(decoded.expiry)
      ? decoded.expiry
      : 3600
  const expiresAtSeconds = timestamp + expirySeconds
  const expiresAt = expiresAtSeconds * 1000
  const invoice = {
    bolt11,
    paymentHash,
    amountMsats,
    amountSats: Math.floor(amountMsats / 1000),
    expiresAt
  }
  if (expiresAt <= nowMs) throw new ExpiredCardPaymentInvoiceError(invoice)
  return invoice
}

/**
 * Extracts the human-readable description/memo from a bolt11 invoice.
 * Returns `null` when absent or undecodable.
 */
export function extractDescription(bolt11: string): string | null {
  try {
    const decoded = decode(bolt11)
    const section = decoded.sections.find(s => s.name === 'description')
    if (!section || !('value' in section)) return null
    const value = section.value
    return typeof value === 'string' && value.length > 0 ? value : null
  } catch {
    return null
  }
}

/**
 * Extracts the expiry timestamp from a bolt11 invoice as a `Date`.
 * Falls back to 10 minutes from now if expiry can't be parsed.
 */
export function extractExpiry(bolt11: string): Date {
  try {
    const decoded = decode(bolt11)
    const timestampSection = decoded.sections.find(s => s.name === 'timestamp')
    const expirySection = decoded.sections.find(s => s.name === 'expiry')
    const timestamp =
      timestampSection && 'value' in timestampSection
        ? Number(timestampSection.value)
        : Math.floor(Date.now() / 1000)
    const expiry =
      expirySection && 'value' in expirySection
        ? Number(expirySection.value)
        : 600
    return new Date((timestamp + expiry) * 1000)
  } catch {
    return new Date(Date.now() + 10 * 60 * 1000)
  }
}
