import { getSettings } from '@/lib/settings'
import {
  buildPublicHost,
  buildPublicUrl,
  mayTrustRequestHost,
  parseEndpoint,
  platformOrigins,
  publicUrlNotConfigured
} from '@/lib/public-url-utils'

export interface PublicEndpoint {
  /**
   * The full hostname this instance is published under (e.g. `app.example.com`).
   * NOT the lightning-address domain — use {@link resolveAddressDomain} for that.
   */
  host: string
  /** The full URL used for LNURL callbacks (e.g. `https://app.example.com`). */
  url: string
}

/**
 * The instance's own URL as the operator configured it: the `endpoint`
 * setting, else the `PUBLIC_URL` environment variable. `null` when neither is
 * set. Read from `process.env` rather than `getConfig()` because many route
 * tests stub the whole config object.
 */
function configuredEndpoint(endpoint?: string | null) {
  return parseEndpoint(endpoint) ?? parseEndpoint(process.env.PUBLIC_URL)
}

/** The `PUBLIC_URL` environment variable as an origin, `null` when unset. */
export function envPublicUrl(): string | null {
  const parsed = parseEndpoint(process.env.PUBLIC_URL)
  return parsed ? `${parsed.protocol}//${parsed.host}` : null
}

/**
 * Resolves the platform's public-facing host and URL.
 *
 * Settings:
 * - `endpoint` — full URL where this instance runs (e.g. `https://app.example.com`).
 *   Bare hosts are accepted; missing protocol falls back to `https://`.
 * - `domain` — the root domain used for the lightning address (e.g. `example.com`).
 *
 * Priority:
 * 1. `endpoint` (parsed as URL — protocol respected, https default).
 * 2. `domain` (https default).
 * 3. `PUBLIC_URL` environment variable, parsed like `endpoint`. Below both
 *    settings: an installer writes it before any admin exists, and what an
 *    admin configures afterwards must win.
 * 4. Request `host` header (fallback for local/dev).
 *
 * @param options.configuredOnly - For URLs that end up in an email (a
 *   sign-in or link-this-email token, the brand link). Two differences. The
 *   order is `endpoint`, `PUBLIC_URL`, then `domain`: the same order sign-in
 *   accepts a NIP-98 token in (`lib/nip98.ts`), so the link opens where
 *   the browser can then sign in. And in production step 4 is replaced by a
 *   URL the hosting platform assigned (`platformOrigins`), or a 503 when
 *   there is none.
 */
export async function resolvePublicEndpoint(
  request?: {
    headers: { get: (k: string) => string | null }
  },
  options: { configuredOnly?: boolean } = {}
): Promise<PublicEndpoint> {
  const settings = await getSettings(['domain', 'endpoint'], {
    cache: 'hot'
  })

  const domainHost = buildPublicHost(settings.domain)
  const parsed =
    parseEndpoint(settings.endpoint) ??
    (options.configuredOnly || !domainHost
      ? parseEndpoint(process.env.PUBLIC_URL)
      : null)
  if (parsed) {
    return {
      host: parsed.host,
      url: `${parsed.protocol}//${parsed.host}`
    }
  }

  if (domainHost) {
    return { host: domainHost, url: buildPublicUrl(domainHost) }
  }

  if (options.configuredOnly && !mayTrustRequestHost()) {
    // A platform-assigned URL will do: the one the request came in on when it
    // is one of them (a preview deployment), else the first (production).
    const platform = platformOrigins()
    const requested = `https://${request?.headers.get('host')?.toLowerCase()}`
    const url = platform.find(origin => origin === requested) ?? platform[0]
    if (!url) throw publicUrlNotConfigured()
    return { host: new URL(url).host, url }
  }

  const headerHost = request?.headers.get('host') || 'localhost:3000'
  return { host: headerHost, url: buildPublicUrl(headerHost) }
}

/**
 * Resolves the hostname that labels lightning addresses (`username@<host>`).
 *
 * The mirror of {@link resolveApiUrl}: that one is where the instance is
 * *reachable*, this one is what the address is *called*. They differ whenever
 * the API lives on its own host — `endpoint=https://beta.lacrypta.ar` while
 * `domain=lacrypta.ar` — so LUD-16 metadata must never label an address with
 * the endpoint host.
 *
 * Priority:
 * 1. `domain`.
 * 2. `endpoint` host, then `PUBLIC_URL` host (instances that never configured
 *    a separate domain).
 * 3. Request `host` header, then the request URL's host (fallback for local/dev).
 */
export async function resolveAddressDomain(request?: {
  headers: { get: (k: string) => string | null }
  url?: string
}): Promise<string> {
  const settings = await getSettings(['domain', 'endpoint'], {
    cache: 'hot'
  })

  const host = buildPublicHost(settings.domain)
  if (host) return host

  return (
    configuredEndpoint(settings.endpoint)?.host ||
    request?.headers.get('host') ||
    (request?.url && new URL(request.url).host) ||
    'localhost:3000'
  )
}

/**
 * Resolves the API URL of *this instance* — the address where the server is
 * actually reachable and clients should send requests.
 *
 * Unlike {@link resolvePublicEndpoint}, this deliberately does **not** fall back
 * to the lightning-address `domain` setting. An instance served at
 * `http://localhost:55067` may advertise a public address domain of
 * `lacrypta.ar` for LUD-16, but a device token must be bound to the former — the
 * URL the device will actually call — not the latter.
 *
 * Priority:
 * 1. `endpoint` setting (parsed as URL — protocol respected, https default).
 * 2. `PUBLIC_URL` environment variable, same parsing.
 * 3. Request `host` header (the URL the request came in on; `localhost:3000`
 *    when absent).
 */
export async function resolveApiUrl(request?: {
  headers: { get: (k: string) => string | null }
}): Promise<string> {
  const configured = await resolveConfiguredApiUrl()
  if (configured) return configured

  const headerHost = request?.headers.get('host') || 'localhost:3000'
  return buildPublicUrl(headerHost)
}

/**
 * The operator-configured public URL (`endpoint` setting, else `PUBLIC_URL`)
 * as an origin, or `null` when neither is set.
 *
 * Unlike {@link resolveApiUrl} this never falls back to request headers, so
 * callers that bind a credential to this instance (NIP-98 `u` tags) can tell
 * a trusted URL from a client-supplied one.
 */
export async function resolveConfiguredApiUrl(): Promise<string | null> {
  const { endpoint } = await getSettings(['endpoint'], { cache: 'hot' })
  const parsed = configuredEndpoint(endpoint)
  return parsed ? `${parsed.protocol}//${parsed.host}` : null
}

/**
 * Cache headers for a public response that carries this instance's URL. With
 * no configured address the URL came from the request's `Host`, and a shared
 * cache that does not key on it would hand one client's host to everyone.
 */
export async function publicUrlCacheHeaders(
  cacheControl: string
): Promise<{ 'Cache-Control': string }> {
  const configured = await resolveConfiguredApiUrl()
  return { 'Cache-Control': configured ? cacheControl : 'no-store' }
}

/**
 * `https://<domain>` when the `domain` setting is set, else `null`: where an
 * emailed link points when neither `endpoint` nor `PUBLIC_URL` is set, and so
 * an address sign-in has to accept then.
 */
export async function resolveDomainUrl(): Promise<string | null> {
  const { domain } = await getSettings(['domain'], { cache: 'hot' })
  return buildPublicUrl(buildPublicHost(domain)) || null
}

/**
 * Says once at boot that nobody can sign in: a production instance with no
 * `endpoint`, `domain`, `PUBLIC_URL`, platform URL or LAN opt-in refuses every
 * sign-in. Never throws.
 */
export async function warnIfNoPublicAddress(): Promise<void> {
  if (mayTrustRequestHost()) return
  if (process.env.NIP98_ALLOW_LAN_ORIGINS === 'true') return
  if (platformOrigins().length > 0) return
  try {
    if ((await resolveConfiguredApiUrl()) || (await resolveDomainUrl())) return
    const { logger } = await import('@/lib/logger')
    logger.warn(
      'No public address is configured (endpoint or domain setting, PUBLIC_URL): sign-in and emailed links are refused until one is set.'
    )
  } catch {
    // Settings unreadable at boot: the request path reports that itself.
  }
}
