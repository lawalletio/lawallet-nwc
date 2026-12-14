import {
  DestinationParseError,
  normalizeLightningInput,
  parseDestination as parseSendDestination
} from '@/lib/client/nwc/parse-destination'

/**
 * What a recipient pasted, scanned or tapped on the withdraw-link landing.
 * Only receiving destinations are claimable; the server re-validates both.
 */
export type ClaimDestination =
  | { kind: 'invoice'; value: string; amountSats: number | null }
  | { kind: 'address'; value: string }
  /** An LNURL-withdraw (a BoltCard, another withdraw link): it pays, it can't receive. */
  | { kind: 'paying' }
  | { kind: 'invalidInvoice' }
  | { kind: 'unsupported' }

const WITHDRAW_LINK_URL = /^https?:\/\/[^/]+\/w\/[A-Za-z0-9_-]{43}(?:[/?#]|$)/i

export function parseDestination(raw: string): ClaimDestination | null {
  const text = raw.replace(/\s+/g, '')
  if (!text) return null
  if (
    WITHDRAW_LINK_URL.test(text) ||
    /^lnurlw:\/\//i.test(normalizeLightningInput(text))
  ) {
    return { kind: 'paying' }
  }
  try {
    const dest = parseSendDestination(text)
    if (dest.kind === 'invoice') {
      return {
        kind: 'invoice',
        value: dest.bolt11.toLowerCase(),
        amountSats: dest.amountSats
      }
    }
    if (dest.kind === 'lnurl-pay' && dest.address) {
      return { kind: 'address', value: dest.address.toLowerCase() }
    }
    // A bare lnurl1 can't be told apart from a withdraw without a request.
    return { kind: 'unsupported' }
  } catch (err) {
    return err instanceof DestinationParseError && err.code === 'invalidInvoice'
      ? { kind: 'invalidInvoice' }
      : { kind: 'unsupported' }
  }
}
