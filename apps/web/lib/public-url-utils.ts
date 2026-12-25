import { ApiError } from '@/types/server/errors'

function normalizePart(value?: string): string {
  return value?.trim().toLowerCase() || ''
}

/**
 * Whether a host is this machine. Drives http-vs-https everywhere we build a
 * URL for a host we did not hard-code — guessing from `NODE_ENV` instead is
 * the bug that makes a dev build unable to talk to any real domain.
 */
export function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host.startsWith('localhost:') ||
    host.endsWith('.localhost') ||
    host.includes('.localhost:') ||
    // The whole address: `127.example.com` is a public name.
    /^127\.\d+\.\d+\.\d+(:\d+)?$/.test(host)
  )
}

/**
 * Whether a hostname is only reachable on the local network: localhost, mDNS
 * (`umbrel.local`) or a private IPv4 address.
 */
export function isLanHostname(hostname: string): boolean {
  return (
    isLocalHost(hostname) ||
    hostname.endsWith('.local') ||
    /^10\.\d+\.\d+\.\d+$/.test(hostname) ||
    /^192\.168\.\d+\.\d+$/.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(hostname)
  )
}

/**
 * Whether the request's own `Host` may stand in for an unconfigured public
 * URL. Never in production: the header is client-supplied wherever the app is
 * reachable without a header-rewriting proxy.
 */
export function mayTrustRequestHost(): boolean {
  return process.env.NODE_ENV !== 'production'
}

/**
 * Why sign-in and emailed links are refused on a production instance that was
 * never told its address. Its own code and message, so the sign-in screen can
 * show the operator what to set instead of "invalid credentials".
 */
export function publicUrlNotConfigured(): ApiError {
  return new ApiError(
    'This server has no public address configured: set the endpoint in Settings or PUBLIC_URL',
    { statusCode: 503, code: 'PUBLIC_URL_NOT_CONFIGURED' }
  )
}

/**
 * Origins the hosting platform itself assigns to this deployment — on Vercel,
 * its system variables (production domain, branch alias, deployment URL). The
 * client cannot set them, so they are as trustworthy as configuration. Empty
 * on every other host.
 *
 * A preview deployment leaves the production domain out: it is not served
 * there, and listing it would make a preview accept sign-in tokens that were
 * signed for production.
 */
export function platformOrigins(): string[] {
  return [
    process.env.VERCEL_ENV === 'preview'
      ? undefined
      : process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_URL
  ]
    .filter((host): host is string => Boolean(host))
    .map(host => `https://${host.toLowerCase()}`)
}

/**
 * Normalizes the configured `domain` into a host string, lowercasing and
 * trimming it. Returns `''` when `domain` is missing.
 */
export function buildPublicHost(domain?: string): string {
  return normalizePart(domain)
}

/**
 * Wraps `host` in a scheme — `http://` for any localhost variant,
 * `https://` otherwise. Returns `''` when `host` is missing.
 */
export function buildPublicUrl(host?: string): string {
  const cleanHost = normalizePart(host)

  if (!cleanHost) {
    return ''
  }

  return `${isLocalHost(cleanHost) ? 'http' : 'https'}://${cleanHost}`
}

/**
 * Parses the configured `endpoint` setting, which holds either a full URL
 * (`https://app.example.com:8080`) or a bare host (`app.example.com:8080`).
 * Trims whitespace, strips trailing slashes, and lowercases the result.
 *
 * Protocol resolution:
 * - If the input has `http://` or `https://`, that scheme is preserved.
 * - If no scheme is present, falls back to `https://` — except for localhost
 *   variants which fall back to `http://`.
 *
 * Returns `null` for empty or unparseable input.
 */
export function parseEndpoint(
  value?: string | null
): { protocol: 'http:' | 'https:'; host: string } | null {
  const cleaned = value?.trim().replace(/\/+$/, '').toLowerCase()
  if (!cleaned) return null

  const schemeMatch = cleaned.match(/^(https?):\/\/(.+)$/)
  if (schemeMatch) {
    const host = schemeMatch[2]
    if (!host) return null
    return { protocol: `${schemeMatch[1]}:` as 'http:' | 'https:', host }
  }

  // No scheme — fallback to https (or http for localhost variants).
  return {
    protocol: isLocalHost(cleaned) ? 'http:' : 'https:',
    host: cleaned
  }
}

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i

/**
 * A public DNS name, hostname only: no protocol, no path, no IP. Labels are
 * 1–63 characters (letters, digits, hyphens; no leading or trailing hyphen),
 * 253 characters in all, at least one dot and a TLD of two or more letters.
 */
export function isValidDomain(value: string): boolean {
  return DOMAIN_PATTERN.test(value.trim())
}
