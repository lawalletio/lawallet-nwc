import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { getConfig } from '@/lib/config'
import { MAX_FORWARD_HOPS } from './forward-hops'

/**
 * Marks an HTTP request this instance makes to its own LUD-16 endpoints
 * (a local ALIAS or forwarding destination, see `safeGet` in `./lnurl.ts`).
 *
 * Those requests all arrive from one address — loopback, or the platform's
 * shared egress — so counting them against the callback's per-IP budget lets
 * one customer's forwarding starve everybody else's. A verified self-call
 * skips that limiter instead, and is bounded by its own budget: the proof
 * carries how deep the chain of self-calls already is, and nothing is sent
 * past {@link MAX_SELF_CALL_DEPTH}. One public request can therefore cause at
 * most that many, whatever the addresses point at (`a` proxies `b`, `b`
 * aliases `a` recurses over HTTP otherwise).
 *
 * The proof is an HMAC under a server-only secret over the depth, path and
 * query, valid for a minute. Nothing a client can send (a User-Agent, a
 * forwarded IP) earns the exemption or resets the depth.
 */
export const SELF_CALL_HEADER = 'x-lawallet-self-call'
/**
 * The longest chain the forwarding rules allow: each of its hops may sit
 * behind an alias, and both the proxy and the alias cost one self-call.
 */
export const MAX_SELF_CALL_DEPTH = 2 * MAX_FORWARD_HOPS
const MAX_SKEW_MS = 60_000

/**
 * Sent with a lookup that leaves this instance: the depth alone, unsigned. A
 * remote server can redirect that lookup back here under any hostname (a
 * platform alias, a DNS name of its own), where it would start a fresh chain
 * and loop for as long as each hop answers. The proof cannot go along — it
 * would hand the exemption to that server — but the count can: it earns
 * nothing, and a client that forges it only gets refused sooner.
 */
export const LOOKUP_DEPTH_HEADER = 'x-lawallet-lookup-depth'

/** The request being served; depth 0 for a public request or a job. */
const served = new AsyncLocalStorage<{ depth: number; verified: boolean }>()

function nextDepth(): number {
  const depth = (served.getStore()?.depth ?? 0) + 1
  if (depth > MAX_SELF_CALL_DEPTH) {
    throw new Error('LUD-16 destination chain is too deep')
  }
  return depth
}

/** Headers for a lookup or callback sent to another server. */
export function remoteHopHeaders(): Record<string, string> {
  return { [LOOKUP_DEPTH_HEADER]: String(nextDepth()) }
}

// Last resort, right only for a single process calling itself over loopback.
const processSecret = randomBytes(32).toString('hex')

/**
 * Every secret here is optional (JWT included), but all workers of one
 * instance must sign alike or a self-call served by another worker is
 * unverifiable and lands back on the public limiter. The database URL is what
 * they always share, and it is exactly as secret as the database: an install
 * still on the example credentials has no secret here, and no rate limit worth
 * the name either. It is read from the environment, not the config, whose
 * build-time default is a public constant.
 */
function secret(): string {
  let configured: string | undefined
  try {
    const config = getConfig(false)
    configured =
      config.jwt?.secret || config.nwcVault?.secret || config.keyVault?.secret
  } catch {
    // No config: fall through to what the environment offers.
  }
  return configured || process.env.DATABASE_URL || processSecret
}

function mac(timestamp: string, depth: number, url: URL): string {
  return createHmac('sha256', secret())
    .update(
      `lud16-self-call.${timestamp}.${depth}.${url.pathname}${url.search}`
    )
    .digest('hex')
}

/**
 * Headers to send with a request to this instance's own LUD-16 endpoint.
 * Throws once the chain of self-calls is as deep as it may get.
 */
export function selfCallHeaders(url: URL): Record<string, string> {
  const depth = nextDepth()
  const timestamp = String(Date.now())
  return {
    [SELF_CALL_HEADER]: `${timestamp}.${depth}.${mac(timestamp, depth, url)}`
  }
}

/** The depth a fresh proof minted by this instance vouches for, else 0. */
function verifiedDepth(request: Request): number {
  const [timestamp, rawDepth, presented] =
    request.headers.get(SELF_CALL_HEADER)?.split('.') ?? []
  if (!timestamp || !rawDepth || !presented) return 0
  const age = Date.now() - Number(timestamp)
  if (!Number.isFinite(age) || Math.abs(age) > MAX_SKEW_MS) return 0
  const depth = Number(rawDepth)
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_SELF_CALL_DEPTH) {
    return 0
  }
  const a = Buffer.from(mac(timestamp, depth, new URL(request.url)))
  const b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b) ? depth : 0
}

/**
 * Wraps a route handler so that the lookups it makes continue the chain of the
 * request it is serving, and {@link isSelfCall} can tell a verified self-call
 * from everything else.
 */
export function withSelfCallDepth<
  Req extends Request,
  Rest extends unknown[],
  R
>(
  handler: (request: Req, ...rest: Rest) => R
): (request: Req, ...rest: Rest) => R {
  return (request, ...rest) => {
    const verified = verifiedDepth(request)
    const claimed = Number(request.headers.get(LOOKUP_DEPTH_HEADER))
    const depth =
      verified ||
      (claimed >= 1 ? Math.min(Math.floor(claimed), MAX_SELF_CALL_DEPTH) : 0)
    return served.run({ depth, verified: verified > 0 }, () =>
      handler(request, ...rest)
    )
  }
}

/** True inside a handler serving a request this instance verifiably made. */
export function isSelfCall(): boolean {
  return served.getStore()?.verified ?? false
}
