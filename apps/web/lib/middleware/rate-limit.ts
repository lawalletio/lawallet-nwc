import { getConfig } from '@/lib/config'
import { TooManyRequestsError } from '@/types/server/errors'
import { logger } from '@/lib/logger'
import { redactPathBearerTokens } from '@/lib/observability/pii'

/**
 * Rate limit result with metadata for headers
 */
export interface RateLimitResult {
  success: boolean
  limit: number
  remaining: number
  reset: number // Unix timestamp (seconds)
}

/**
 * Rate limit options per endpoint type
 */
export interface RateLimitOptions {
  /** Custom window in milliseconds (overrides config) */
  windowMs?: number
  /** Custom max requests (overrides config) */
  maxRequests?: number
  /** Custom max requests for authenticated users (overrides config) */
  maxRequestsAuth?: number
  /** Custom identifier (defaults to IP) */
  identifier?: string
  /** Whether the request is authenticated */
  isAuthenticated?: boolean
  /**
   * Counter namespace. Callers sharing a bucket share one counter, so a
   * high-volume endpoint must never share with a low-limit one: a few
   * username-availability lookups would otherwise exhaust the 5/min
   * `sensitive` budget that card activation reads from. Presets set this;
   * callers passing raw options fall back to `'default'`.
   *
   * Deliberately NOT the request path — dynamic segments like
   * `/api/cards/<id>/scan` would let a caller mint a fresh counter per
   * attacker-chosen id and bypass the limit entirely.
   */
  bucket?: string
  /**
   * Counts even with `RATE_LIMIT_ENABLED=false`: for a limit that keeps us
   * inside a third party's quota instead of protecting this server.
   */
  always?: boolean
}

/**
 * In-memory store for rate limiting
 * Maps identifier -> { count, resetTime }
 */
interface RateLimitEntry {
  count: number
  resetTime: number
}

const inMemoryStore = new Map<string, RateLimitEntry>()

/**
 * Clean up expired entries periodically
 */
function cleanupExpiredEntries(): void {
  const now = Date.now()
  for (const [key, entry] of inMemoryStore.entries()) {
    if (entry.resetTime <= now) {
      inMemoryStore.delete(key)
    }
  }
}

// Run cleanup every minute
if (typeof setInterval !== 'undefined') {
  setInterval(cleanupExpiredEntries, 60_000)
}

/**
 * Extracts the client IP used to key rate limits.
 *
 * Only the right end of `x-forwarded-for` can be trusted: every proxy appends
 * the peer it saw, and everything to the left of that came from the client.
 * Keying on the first entry let a client rotate it to get a fresh bucket per
 * request. With `hops` proxies appending to the header, the client is the
 * entry `hops` places from the right. Vercel overwrites the header with the
 * client address, which is the single-proxy case.
 *
 * Next.js fills `x-forwarded-for` from the socket only when the header is
 * absent, so a server exposed with no proxy in front cannot tell a forged
 * header from a real one.
 *
 * Falls back to `x-real-ip`, then `cf-connecting-ip`, when the header is
 * missing (in-process requests that skipped the Next.js server).
 *
 * @param hops - Proxies in front that append to `x-forwarded-for`
 *   (`TRUSTED_PROXY_HOPS`, default 1).
 * @returns The resolved IP, or `'unknown'` when no proxy header is present.
 */
export function getClientIp(
  request: Request,
  hops = getConfig(false).rateLimit.trustedProxyHops ?? 1
): string {
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (forwardedFor) {
    const ips = forwardedFor
      .split(',')
      .map(ip => ip.trim())
      .filter(Boolean)
    // Fewer entries than proxies: every entry was added by a trusted proxy,
    // and the leftmost is the closest to the client.
    const ip = ips[Math.max(0, ips.length - hops)]
    if (ip) return ip
  }

  const realIp = request.headers.get('x-real-ip')
  if (realIp) return realIp

  const cfConnectingIp = request.headers.get('cf-connecting-ip')
  if (cfConnectingIp) return cfConnectingIp

  // Fallback to a default identifier
  return 'unknown'
}

/**
 * In-memory rate limiter implementation
 * Suitable for single-instance deployments or development
 */
function checkRateLimitInMemory(
  identifier: string,
  windowMs: number,
  maxRequests: number
): RateLimitResult {
  const now = Date.now()
  const key = identifier
  const entry = inMemoryStore.get(key)

  // If no entry or expired, create new window
  if (!entry || entry.resetTime <= now) {
    const resetTime = now + windowMs
    inMemoryStore.set(key, { count: 1, resetTime })
    return {
      success: true,
      limit: maxRequests,
      remaining: maxRequests - 1,
      reset: Math.ceil(resetTime / 1000)
    }
  }

  // Increment counter
  entry.count++
  inMemoryStore.set(key, entry)

  const remaining = Math.max(0, maxRequests - entry.count)
  const success = entry.count <= maxRequests

  return {
    success,
    limit: maxRequests,
    remaining,
    reset: Math.ceil(entry.resetTime / 1000)
  }
}

const UPSTASH_TIMEOUT_MS = 300
const UPSTASH_WARN_INTERVAL_MS = 60_000
let lastUpstashWarnAt = 0
let warnedHalfConfig = false

/** A failure this module raised itself: its message is safe to log. */
class UpstashError extends Error {
  override name = 'UpstashError'
}

/**
 * Shared fixed-window limiter over Upstash's REST `/pipeline` endpoint, so
 * every serverless instance counts against one counter.
 *
 * Windows are aligned to the epoch and the window index is part of the key,
 * so the reset time is computed locally and each check costs two billed
 * commands (INCR + PEXPIREAT) — no PTTL round-trip and no MULTI/EXEC
 * overhead (Upstash bills a transaction as N + 2). PEXPIREAT is absolute, so
 * re-sending it on every hit never extends the window.
 *
 * @throws On HTTP failure, a per-command error, or the timeout — the caller
 * falls back to in-memory.
 */
async function checkRateLimitUpstash(
  key: string,
  windowMs: number,
  maxRequests: number,
  upstash: { url: string; token: string }
): Promise<RateLimitResult> {
  const window = Math.floor(Date.now() / windowMs)
  const resetMs = (window + 1) * windowMs
  const windowKey = `${key}:${window}`

  const res = await fetch(`${upstash.url.replace(/\/+$/, '')}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${upstash.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify([
      ['INCR', windowKey],
      // A second of slack so a slow request can't recreate an expired key.
      ['PEXPIREAT', windowKey, String(resetMs + 1000)]
    ]),
    signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    cache: 'no-store'
  })
  if (!res.ok) throw new UpstashError(`Upstash HTTP ${res.status}`)

  const replies = (await res.json()) as unknown
  if (!Array.isArray(replies)) throw new UpstashError('Upstash: bad reply')
  const failed = (replies as { error?: string }[]).find(r => r?.error)
  if (failed) throw new UpstashError(`Upstash: ${failed.error}`)

  const count = Number(replies[0]?.result)
  if (!Number.isFinite(count)) throw new UpstashError('Upstash: bad INCR reply')

  return {
    success: count <= maxRequests,
    limit: maxRequests,
    remaining: Math.max(0, maxRequests - count),
    reset: Math.ceil(resetMs / 1000)
  }
}

/**
 * Check rate limit for a request. Uses Upstash Redis when
 * `UPSTASH_REDIS_URL` + `UPSTASH_REDIS_TOKEN` are set; otherwise, or whenever
 * Redis errors or times out, the per-instance in-memory store. Never fails
 * closed on a Redis outage.
 */
export async function checkRateLimit(
  request: Request,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const config = getConfig(false)

  // If rate limiting is disabled, always allow
  if (!config.rateLimit.enabled && !options.always) {
    return {
      success: true,
      limit: Infinity,
      remaining: Infinity,
      reset: 0
    }
  }

  const windowMs = options.windowMs ?? config.rateLimit.windowMs
  const maxRequests = options.isAuthenticated
    ? (options.maxRequestsAuth ?? config.rateLimit.maxRequestsAuth)
    : (options.maxRequests ?? config.rateLimit.maxRequests)

  const identifier = options.identifier ?? getClientIp(request)
  const prefix = options.isAuthenticated ? 'auth' : 'anon'
  const bucket = options.bucket ?? 'default'
  const key = `ratelimit:${prefix}:${bucket}:${identifier}`

  const { url, token } = config.rateLimit.upstash
  if (url && token) {
    try {
      return await checkRateLimitUpstash(key, windowMs, maxRequests, {
        url,
        token
      })
    } catch (err) {
      const now = Date.now()
      if (now - lastUpstashWarnAt >= UPSTASH_WARN_INTERVAL_MS) {
        lastUpstashWarnAt = now
        // Only our own messages are logged: a fetch TypeError can quote the
        // whole request URL.
        logger.warn({
          msg: 'Upstash rate limit failed; falling back to in-memory',
          errName: err instanceof Error ? err.name : typeof err,
          ...(err instanceof UpstashError ? { err: err.message } : {})
        })
      }
    }
  } else if ((url || token) && !warnedHalfConfig) {
    warnedHalfConfig = true
    logger.warn(
      'Only one of UPSTASH_REDIS_URL / UPSTASH_REDIS_TOKEN is set; rate limiting stays per-instance'
    )
  }

  return checkRateLimitInMemory(key, windowMs, maxRequests)
}

/**
 * Rate-limiting middleware for API routes. Logs at `warn` and throws when the
 * caller exceeds their bucket; otherwise returns the bucket metadata.
 *
 * @throws {TooManyRequestsError} When the bucket for this identifier is exhausted.
 *
 * @example
 * ```ts
 * export async function GET(request: Request) {
 *   await rateLimit(request)
 *   // ... handle request
 * }
 * ```
 *
 * @example With custom options
 * ```ts
 * export async function POST(request: Request) {
 *   await rateLimit(request, {
 *     maxRequests: 10,
 *     windowMs: 60000,
 *     isAuthenticated: !!user
 *   })
 *   // ... handle request
 * }
 * ```
 */
export async function rateLimit(
  request: Request,
  options: RateLimitOptions = {}
): Promise<RateLimitResult> {
  const result = await checkRateLimit(request, options)

  if (!result.success) {
    const retryAfter = Math.max(1, result.reset - Math.floor(Date.now() / 1000))

    logger.warn({
      msg: 'Rate limit exceeded',
      ip: getClientIp(request),
      path: redactPathBearerTokens(new URL(request.url).pathname),
      limit: result.limit,
      retryAfter
    })

    throw new TooManyRequestsError(
      'Rate limit exceeded. Please try again later.',
      {
        retryAfter,
        details: {
          limit: result.limit,
          reset: result.reset
        }
      }
    )
  }

  return result
}

/**
 * Preset rate limit configurations for different endpoint types
 */
export const RateLimitPresets = {
  /** Standard public endpoints (60 req/min) */
  public: { bucket: 'public' } as RateLimitOptions,

  /** Authentication endpoints (10 req/min) */
  auth: {
    bucket: 'auth',
    maxRequests: 10,
    maxRequestsAuth: 30
  } as RateLimitOptions,

  /** Sensitive operations (5 req/min) */
  sensitive: {
    bucket: 'sensitive',
    maxRequests: 5,
    maxRequestsAuth: 20
  } as RateLimitOptions,

  /** Card scan callbacks (high volume, 200 req/min) */
  cardScan: {
    bucket: 'cardScan',
    maxRequests: 200,
    maxRequestsAuth: 500
  } as RateLimitOptions,

  /**
   * Withdraw-link previews and LNURL metadata (600 req/min per IP). An open
   * claim page polls 20 times a minute, and one address can be a whole venue
   * or, behind Umbrel's gateway, every visitor: this is about 30 open pages.
   * It only bounds load. Tokens are 256 random bits, so no rate makes guessing
   * one feasible.
   */
  withdrawLink: {
    bucket: 'withdrawLink',
    maxRequests: 600,
    maxRequestsAuth: 600
  } as RateLimitOptions,

  /**
   * Withdraw-link claims and LUD-03 callbacks, all links together (60 req/min
   * per IP). A claim can make this server request an invoice from a Lightning
   * Address, hence the same budget as `lnurlProbe`. Use `limitClaimAttempts`,
   * which adds the per-link budget below.
   */
  withdrawLinkClaim: {
    bucket: 'withdrawLinkClaim',
    maxRequests: 60,
    maxRequestsAuth: 60
  } as RateLimitOptions,

  /** Claim attempts on one withdraw link (10 req/min per IP and link) */
  withdrawLinkClaimPerLink: {
    bucket: 'withdrawLinkClaimPerLink',
    maxRequests: 10,
    maxRequestsAuth: 10
  } as RateLimitOptions,

  /** LUD16 lookups (high volume, 120 req/min) */
  lud16: {
    bucket: 'lud16',
    maxRequests: 120,
    maxRequestsAuth: 300
  } as RateLimitOptions,

  /**
   * LUD-16 invoice callback. Its own bucket, so LUD-21 status polling (every
   * few seconds per open payment, on `lud16`) cannot use up the budget for
   * creating invoices. Sized like `cardScan`: a venue's payers share one NAT.
   */
  lud16Callback: {
    bucket: 'lud16Callback',
    maxRequests: 200,
    maxRequestsAuth: 500
  } as RateLimitOptions,

  /**
   * Actions that make this server request an invoice from a Lightning Address
   * on a caller's behalf (alias probes, address purchases). When the address
   * is on this instance the request is a signed self-call, exempt from
   * `lud16Callback`, so this is its only budget. Per IP, not per account: a
   * NIP-98 key costs nothing to mint, so a budget keyed on it is unlimited.
   * Well under what the public callback allows the same address directly.
   */
  lnurlProbe: {
    bucket: 'lnurlProbe',
    maxRequests: 60,
    maxRequestsAuth: 60
  } as RateLimitOptions,

  /**
   * Signed FixedFloat calls (30 req/min per IP). The app asks for an open
   * order every 5 seconds. What the whole instance may send is a separate
   * budget, in `lib/integrations/fixedfloat.ts`.
   */
  fixedFloat: {
    bucket: 'fixedFloat',
    maxRequests: 30,
    maxRequestsAuth: 30
  } as RateLimitOptions
} as const
