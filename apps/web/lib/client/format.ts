import { nip19 } from 'nostr-tools'
import { intlLocale } from '@/lib/client/i18n/active-locale'

/**
 * Encodes a hex pubkey to its full `npub1…` (NIP-19) form. Falls back to the
 * input unchanged if it can't be encoded. Use this whenever a pubkey is copied
 * or shown in full so users always get the npub, never the raw hex.
 */
export function toNpub(pubkey: string): string {
  try {
    return nip19.npubEncode(pubkey)
  } catch {
    return pubkey
  }
}

/**
 * Converts a hex pubkey to npub and truncates for display.
 * Example: "npub1abc...xyz4"
 */
export function truncateNpub(pubkey: string, chars: number = 8): string {
  try {
    const npub = nip19.npubEncode(pubkey)
    if (npub.length <= chars * 2 + 3) return npub
    return `${npub.slice(0, chars + 5)}...${npub.slice(-chars)}`
  } catch {
    // Fallback for invalid pubkeys
    return `${pubkey.slice(0, 8)}...${pubkey.slice(-4)}`
  }
}

/**
 * Two-character avatar fallback for a pubkey: the first two characters of its
 * npub *after* the `npub1` prefix, uppercased (e.g. `npub1q8z…` → `Q8`).
 *
 * Deterministic and independent of profile metadata, so the placeholder stays
 * stable while the avatar image loads or when no kind-0 name is available.
 * Returns `??` for a missing pubkey and falls back to the hex prefix if the
 * pubkey can't be encoded.
 */
export function npubInitials(pubkey: string | null | undefined): string {
  if (!pubkey) return '??'
  try {
    // `npub1` is a 5-char prefix, so the data part starts at index 5.
    return nip19.npubEncode(pubkey).slice(5, 7).toUpperCase()
  } catch {
    return pubkey.slice(0, 2).toUpperCase()
  }
}

/**
 * Formats a date string or Date as relative time.
 * Example: "2 hours ago", "3 days ago", "just now"
 */
export function formatRelativeTime(
  date: Date | string | null | undefined
): string {
  if (!date) return '—'
  const now = new Date()
  const d = typeof date === 'string' ? new Date(date) : date
  if (isNaN(d.getTime())) return '—'
  const diffMs = now.getTime() - d.getTime()
  const diffSec = Math.floor(diffMs / 1000)

  const locale = intlLocale()
  if (locale) return relativeTime(locale, diffSec)

  if (diffSec < 60) return 'just now'

  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`

  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return `${diffHours}h ago`

  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 30) return `${diffDays}d ago`

  const diffMonths = Math.floor(diffDays / 30)
  if (diffMonths < 12) return `${diffMonths}mo ago`

  const diffYears = Math.floor(diffDays / 365)
  return `${diffYears}y ago`
}

/** Non-English path of `formatRelativeTime`, same buckets via Intl. */
function relativeTime(locale: string, diffSec: number): string {
  const rtf = new Intl.RelativeTimeFormat(locale, {
    numeric: 'auto',
    style: 'narrow'
  })
  const min = Math.floor(diffSec / 60)
  const hours = Math.floor(min / 60)
  const days = Math.floor(hours / 24)
  if (diffSec < 60) return rtf.format(0, 'second')
  if (min < 60) return rtf.format(-min, 'minute')
  if (hours < 24) return rtf.format(-hours, 'hour')
  if (days < 30) return rtf.format(-days, 'day')
  if (days < 365) return rtf.format(-Math.floor(days / 30), 'month')
  return rtf.format(-Math.floor(days / 365), 'year')
}

/**
 * Formats a millisatoshi integer string without losing sub-sat precision.
 * BigInt arithmetic stays server-side; string slicing keeps this safe in
 * browsers whose JavaScript target does not include BigInt literals.
 */
export function formatMsats(value: string): string {
  const negative = value.startsWith('-')
  const digits = (negative ? value.slice(1) : value).replace(/^0+(?=\d)/, '')
  if (!/^\d+$/.test(digits)) return `${value} msats`

  const padded = digits.padStart(4, '0')
  const whole = padded
    .slice(0, -3)
    .replace(/^0+(?=\d)/, '')
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = padded.slice(-3).replace(/0+$/, '')

  return `${negative ? '−' : ''}${whole}${fraction ? `.${fraction}` : ''} sats`
}

/**
 * Absolute date+time in the wallet's language (device locale otherwise). Accepts anything the platform
 * hands us — an ISO string, epoch millis, or a Date — and returns `fallback`
 * for a missing or unparseable value instead of rendering "Invalid Date".
 */
export function formatDateTime(
  value: string | number | Date | null | undefined,
  fallback = 'Unknown time'
): string {
  if (value === null || value === undefined) return fallback
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return fallback
  return date.toLocaleString(intlLocale(), {
    dateStyle: 'medium',
    timeStyle: 'short'
  })
}

/**
 * Turns a SCREAMING_SNAKE status into sentence case for display:
 * `PARTIALLY_SENT` → `Partially sent`.
 */
export function humanizeStatus(status: string): string {
  const words = status.toLowerCase().replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * Truncates a hex string (card IDs, etc.) for display.
 * Example: "04:ab:cd:ef" → "04:ab:...ef"
 */
export function truncateHex(hex: string, chars: number = 8): string {
  if (hex.length <= chars * 2 + 3) return hex
  return `${hex.slice(0, chars)}...${hex.slice(-chars)}`
}

/** Compact uptime: `42s`, `17m`, `3h 5m`, `2d 4h`. */
export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400)
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`
}
