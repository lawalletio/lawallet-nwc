import { Resolver } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { SimplePool, type Event } from 'nostr-tools'
import { isPrivateNetworkAddress } from '@/lib/proxy/lnurl'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import { ValidationError } from '@/types/server/errors'

/*
 * A wallet's connection string names its own relays, and whoever adds the
 * wallet picks them. Left unchecked, a relay URL on a private network makes
 * this server open a socket (an HTTP upgrade request, path included) to a host
 * only it can reach.
 *
 * One function decides where a relay name may lead: `resolvePublicRelay`. The
 * check before a wallet is used calls it, and so does every socket that dials
 * a relay (`PublicOnlyWebSocket`), first connect and reconnect alike. The
 * socket connects to the addresses that function returned and to nothing
 * else, so the name is never resolved a second time behind the check.
 *
 * apps/listener/src/nwc/private-relay.ts is the same guard for the listener.
 */

export type RelayRefusal = 'private' | 'too_many' | 'unresolved' | 'busy'

/** Refused before any socket opened: nothing was sent anywhere. */
export class RelayRefusedError extends Error {
  constructor(
    readonly reason: RelayRefusal,
    message: string
  ) {
    super(message)
    this.name = 'RelayRefusedError'
  }
}

/** The guard's refusal behind an error, however deep a driver wrapped it. */
export function relayRefusal(error: unknown): RelayRefusedError | null {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e instanceof RelayRefusedError) return e
  }
  return null
}

// Under the SDK's 3 s relay connect timeout, so a slow name fails as a
// refusal and not as a connect that timed out for an unknown reason.
const LOOKUP_TIMEOUT_MS = 2000
// How long a passed check is reused. Bounds the queries a busy wallet causes
// and is how soon a relay that moved is noticed.
const CHECK_TTL_MS = 30_000
const MAX_CHECKED_HOSTS = 1000
// Real connection strings name one to three relays.
export const MAX_RELAY_HOSTS = 5
// ponytail: one cap for the whole process. Lookups are async queries that are
// cancelled at the deadline, so a slot is held for 2 s at most; enough slow
// names at once still refuse other new lookups for that long. A per-owner
// share is the upgrade (the listener has one).
const MAX_PENDING_LOOKUPS = 64

/** The operator runs a relay on a private network and has said so. */
export function privateRelaysAllowed(): boolean {
  return process.env.NWC_ALLOW_PRIVATE_RELAYS?.trim().toLowerCase() === 'true'
}

const refusedPrivate = () =>
  new RelayRefusedError(
    'private',
    'NWC relay is on a private network. Set NWC_ALLOW_PRIVATE_RELAYS=true if you run a relay there.'
  )

const checked = new Map<string, { at: number; addresses: Promise<string[]> }>()
let pendingLookups = 0

/**
 * The public addresses of a relay host, or a `RelayRefusedError`. A name that
 * does not resolve is refused too: "no answer" from a DNS server its owner
 * controls must not count as "safe".
 *
 * Uses its own resolver, not `dns.lookup`: that one runs on a four-thread pool
 * the whole process shares and cannot be cancelled, so a few slow names would
 * stall every other lookup. The price: names that exist only in `/etc/hosts`
 * are not found. Those are private addresses, which need the opt-out anyway.
 */
export function resolvePublicRelay(rawHost: string): Promise<string[]> {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) {
    return isPrivateNetworkAddress(host)
      ? Promise.reject(refusedPrivate())
      : Promise.resolve([host])
  }
  const hit = checked.get(host)
  if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.addresses
  if (pendingLookups >= MAX_PENDING_LOOKUPS) {
    return Promise.reject(
      new RelayRefusedError('busy', 'NWC relay lookup is busy')
    )
  }

  pendingLookups++
  const resolver = new Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 })
  const deadline = setTimeout(() => resolver.cancel(), LOOKUP_TIMEOUT_MS)
  const addresses = Promise.allSettled([
    resolver.resolve4(host),
    resolver.resolve6(host)
  ])
    .then(answers => {
      const found = answers.flatMap(answer =>
        answer.status === 'fulfilled' ? answer.value : []
      )
      if (found.length === 0) {
        throw new RelayRefusedError('unresolved', 'NWC relay does not resolve')
      }
      if (found.some(isPrivateNetworkAddress)) throw refusedPrivate()
      return found
    })
    .finally(() => {
      clearTimeout(deadline)
      pendingLookups--
    })

  checked.delete(host)
  checked.set(host, { at: Date.now(), addresses })
  if (checked.size > MAX_CHECKED_HOSTS) {
    checked.delete(checked.keys().next().value!)
  }
  // A refusal is not remembered: the next use asks again.
  addresses.catch(() => {
    if (checked.get(host)?.addresses === addresses) checked.delete(host)
  })
  return addresses
}

/** Relay hosts a connection string names; empty when it is not a URL. */
function relayHosts(connectionString: string): string[] {
  let relays: string[]
  try {
    relays = new URL(connectionString).searchParams.getAll('relay')
  } catch {
    return [] // the SDK rejects it with its own message
  }
  const hosts = new Set<string>()
  for (const relay of relays) {
    try {
      hosts.add(new URL(relay).hostname)
    } catch {
      // not a URL: the SDK skips or rejects it
    }
  }
  return [...hosts]
}

/**
 * Throws `RelayRefusedError` unless every relay of the connection string
 * resolves to public addresses only. Runs before each use of a wallet, not
 * only when its client is created.
 */
export async function assertPublicRelays(
  connectionString: string
): Promise<void> {
  if (privateRelaysAllowed()) return
  const hosts = relayHosts(connectionString)
  if (hosts.length > MAX_RELAY_HOSTS) {
    throw new RelayRefusedError(
      'too_many',
      `NWC connection string names more than ${MAX_RELAY_HOSTS} relays.`
    )
  }
  await Promise.all(hosts.map(resolvePublicRelay))
}

/**
 * For the routes that store a connection string: a 400 that says why, instead
 * of a wallet that is saved and then refused at every use. A name that does
 * not resolve right now is let through, since that may pass.
 */
export async function assertSavableRelays(
  connectionString: string
): Promise<void> {
  try {
    await assertPublicRelays(connectionString)
  } catch (error) {
    const reason = relayRefusal(error)?.reason
    if (reason === 'private') {
      throw new ValidationError(
        'This server does not connect to relays on a private network.'
      )
    }
    if (reason === 'too_many') {
      throw new ValidationError(
        `A connection string may name at most ${MAX_RELAY_HOSTS} relays.`
      )
    }
  }
}

const pinnedLookup: LookupFunction = (hostname, options, callback) => {
  resolvePublicRelay(hostname).then(
    addresses => {
      const list = addresses.map(address => ({
        address,
        family: isIP(address)
      }))
      if (options.all) callback(null, list)
      else callback(null, list[0].address, list[0].family)
    },
    error => callback(error, '', 0)
  )
}

let pinnedDispatcher: unknown
/**
 * Node's WebSocket takes a `dispatcher`, and a dispatcher takes the `lookup`
 * its sockets use. Node does not export the class to build one, but the
 * dispatcher it installs for fetch and WebSocket is an instance of it.
 */
function relayDispatcher(): unknown {
  if (pinnedDispatcher) return pinnedDispatcher
  const Agent = (
    globalThis as unknown as Record<
      symbol,
      { constructor?: new (options: object) => unknown } | undefined
    >
  )[Symbol.for('undici.globalDispatcher.1')]?.constructor
  if (typeof Agent !== 'function') {
    throw new Error(
      'This runtime cannot pin relay sockets to checked addresses. Set NWC_ALLOW_PRIVATE_RELAYS=true to connect without the check.'
    )
  }
  pinnedDispatcher = new Agent({ connect: { lookup: pinnedLookup } })
  return pinnedDispatcher
}

/**
 * A WebSocket that only ever connects to a public address: the name is
 * resolved by `resolvePublicRelay` on every dial. Hand it to anything that
 * opens relay sockets for a name a user supplied.
 */
export class PublicOnlyWebSocket extends WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    // A literal address never reaches `lookup`.
    if (isIP(host) && isPrivateNetworkAddress(host)) throw refusedPrivate()
    super(url, { protocols, dispatcher: relayDispatcher() } as never)
  }
}

/**
 * Publishes an event to relays somebody else named: a payer's zap request, a
 * wallet's notification settings. Relays the guard refuses are left out.
 * Resolves with the first relay that accepts the event.
 */
export async function publishToPublicRelays(
  named: string[],
  event: Event,
  timeoutMs: number,
  timeoutMessage: string
): Promise<void> {
  const guarded = !privateRelaysAllowed()
  const checks = await Promise.allSettled(
    named.map(async relay => {
      if (guarded) await resolvePublicRelay(new URL(relay).hostname)
      return relay
    })
  )
  const relays = checks.flatMap(check =>
    check.status === 'fulfilled' ? [check.value] : []
  )
  if (relays.length === 0) throw new Error('No relay to publish to')

  // The option exists at runtime; the published type leaves it out.
  const pool = new SimplePool(
    (guarded ? { websocketImplementation: PublicOnlyWebSocket } : {}) as object
  )
  try {
    await withTimeout(
      Promise.any(pool.publish(relays, event)),
      timeoutMs,
      timeoutMessage
    )
  } finally {
    pool.close(relays)
  }
}

/** Test seam: forget every passed check. */
export function resetRelayGuardForTests(): void {
  checked.clear()
}
