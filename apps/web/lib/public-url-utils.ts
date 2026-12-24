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
    // A loopback address, not any name that starts like one: `127.evil.com`
    // is a public host its owner controls.
    /^127(\.\d{1,3}){3}(:\d+)?$/.test(host)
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
 * Origins the hosting platform itself assigns to this deployment — on Vercel,
 * its system variables (production domain, branch alias, deployment URL). The
 * client cannot set them, so they are as trustworthy as configuration. Empty
 * on every other host.
 */
export function platformOrigins(): string[] {
  return [
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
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
