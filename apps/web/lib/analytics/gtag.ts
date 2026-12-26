import type { AnalyticsEventName } from './events'

// Patterns for values we never want to send to a third party. Defense in
// depth — call sites should already pass categorical params only, but if a
// pubkey, npub, ln address, or NWC URI sneaks in, drop it here.
import { PII_PATTERNS, redactPathBearerTokens } from '@/lib/observability/pii'

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void
    dataLayer?: unknown[]
  }
}

export type EventParams = Record<string, string | number | boolean | undefined>

function looksLikePII(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return PII_PATTERNS.some(p => p.test(value))
}

function sanitize(params: EventParams | undefined): EventParams | undefined {
  if (!params) return undefined
  const out: EventParams = {}
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    if (looksLikePII(value)) {
      if (process.env.NODE_ENV !== 'production') {
        console.warn(`[analytics] dropped PII-shaped value for param "${key}"`)
      }
      continue
    }
    out[key] = value
  }
  return out
}

/**
 * Fire a Google Analytics event. No-ops when `window.gtag` is undefined
 * (e.g. before the script loads, in tests, or when no `gtag_id` is set).
 *
 * Anonymity is enforced two ways: the `<GoogleAnalytics>` init script
 * configures `anonymize_ip` / `allow_google_signals=false` /
 * `allow_ad_personalization_signals=false`, and this helper strips any
 * PII-shaped values from the params before forwarding.
 */
export function trackEvent(
  name: AnalyticsEventName,
  params?: EventParams
): void {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') {
    return
  }
  window.gtag('event', name, sanitize(params))
}

/** Sensitive query keys we strip from `page_path` before reporting. */
const SENSITIVE_QUERY_KEYS = new Set([
  'invoice',
  'lnurl',
  'code',
  'token',
  'secret',
  'pubkey',
  'npub',
  // LUD-01 fallback on withdraw-link share URLs: the LNURL encodes the token.
  'lightning'
])

/**
 * Build a sanitized `page_path` for `page_view` events. Redacts bearer
 * credentials in the path (`/w/<token>` → `/w/[token]`, see
 * `BEARER_TOKEN_PATH_PATTERNS`) and strips known sensitive query parameters
 * so things like LNURL strings never end up in GA.
 */
export function sanitizePagePath(
  pathname: string,
  searchParams?: URLSearchParams | null
): string {
  pathname = redactPathBearerTokens(pathname)
  if (!searchParams) return pathname
  const sp = new URLSearchParams(searchParams)
  for (const key of SENSITIVE_QUERY_KEYS) {
    if (sp.has(key)) sp.delete(key)
  }
  const qs = sp.toString()
  return qs ? `${pathname}?${qs}` : pathname
}

/** A full URL with `sanitizePagePath` applied; '' when it doesn't parse. */
export function sanitizeUrl(href: string): string {
  try {
    const url = new URL(href)
    return url.origin + sanitizePagePath(url.pathname, url.searchParams)
  } catch {
    return ''
  }
}

/**
 * gtag.js stamps every hit (its own engagement events included) with the
 * page's full URL and referrer. Pin sanitized ones so a bearer URL never
 * leaves the browser. Call before any hit and after every navigation.
 */
export function pinSanitizedLocation(): void {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') {
    return
  }
  window.gtag('set', {
    page_location: sanitizeUrl(window.location.href),
    page_referrer: sanitizeUrl(document.referrer)
  })
}
