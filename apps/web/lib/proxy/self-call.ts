import { createHmac, timingSafeEqual } from 'node:crypto'
import { getConfig } from '@/lib/config'

/**
 * Marks an HTTP request this instance makes to its own LUD-16 endpoints
 * (a local ALIAS or forwarding destination, see `safeGet` in `./lnurl.ts`).
 *
 * Those requests all arrive from one address — loopback, or the platform's
 * shared egress — so counting them against the public per-IP budget lets one
 * customer's alias starve everybody else's. The public request that triggered
 * the self-call was already rate limited, and the hop counter bounds how many
 * self-calls it can fan out into, so a verified one skips the public limiter.
 *
 * The proof is an HMAC under a server-only secret over the path and query,
 * valid for a minute. Nothing a client can send (a User-Agent, a forwarded
 * IP) earns the exemption.
 */
export const SELF_CALL_HEADER = 'x-lawallet-self-call'
const MAX_SKEW_MS = 60_000

function mac(timestamp: string, url: URL): string | null {
  let secret: string | undefined
  try {
    secret = getConfig(false).jwt.secret
  } catch {
    // No config, no proof: the call is treated like any public one.
  }
  if (!secret) return null
  return createHmac('sha256', secret)
    .update(`lud16-self-call.${timestamp}.${url.pathname}${url.search}`)
    .digest('hex')
}

/** Headers to send with a request to this instance's own LUD-16 endpoint. */
export function selfCallHeaders(url: URL): Record<string, string> {
  const timestamp = String(Date.now())
  const signature = mac(timestamp, url)
  return signature ? { [SELF_CALL_HEADER]: `${timestamp}.${signature}` } : {}
}

/** True only for a request carrying a fresh proof minted by this instance. */
export function isSelfCall(request: Request): boolean {
  const [timestamp, presented] =
    request.headers.get(SELF_CALL_HEADER)?.split('.') ?? []
  if (!timestamp || !presented) return false
  const age = Date.now() - Number(timestamp)
  if (!Number.isFinite(age) || Math.abs(age) > MAX_SKEW_MS) return false
  const expected = mac(timestamp, new URL(request.url))
  if (!expected) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}
