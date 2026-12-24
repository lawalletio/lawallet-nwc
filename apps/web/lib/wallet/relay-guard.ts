import { Resolver } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { SimplePool, type Event } from 'nostr-tools'
import { isPrivateNetworkAddress } from '@/lib/proxy/lnurl'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import { ValidationError } from '@/types/server/errors'

/*
 * Relay names come from the wallet's owner, so this server connects only to
 * relays on public addresses.
 *
 * One function decides where a relay name may lead: `resolvePublicRelay`. The
 * check before a wallet is used calls it, and so does every socket that dials
 * a relay (`PublicOnlyWebSocket`), first connect and reconnect alike. The
 * socket connects to the addresses that function returned and to nothing else.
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
// Per nameserver and try, so a silent first one leaves time to ask the next.
const SERVER_TIMEOUT_MS = 600
const LOOKUP_TRIES = 3
// How long a passed check is reused. Bounds the queries a busy wallet causes
// and is how soon a relay that moved is noticed.
const CHECK_TTL_MS = 30_000
// How long the last public addresses stand in when a new lookup gets no answer,
// so a DNS outage does not stop wallets that work.
const STALE_TTL_MS = 10 * 60_000
const MAX_CHECKED_HOSTS = 1000
// Real connection strings name one to three relays.
export const MAX_RELAY_HOSTS = 5
const MAX_PENDING_LOOKUPS = 64
// Slow names from one owner hold up only that owner's other wallets.
const MAX_PENDING_PER_OWNER = 5
// Lookups nobody can be named for share one allowance, half of the total: a
// socket that dials, the relays of a payer's zap request, the proxy wallet.
const NO_OWNER = 'no-owner'
const MAX_PENDING_NO_OWNER = 32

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
/** The last answer of each host that passed, for `STALE_TTL_MS`. */
const lastPassed = new Map<string, { at: number; addresses: string[] }>()
let pendingLookups = 0
const pendingByOwner = new Map<string, number>()
/** Whose wallet a connection string is, for the per-owner limit. */
const owners = new Map<string, string>()

/**
 * Says whose wallet a connection string is before it is used. Without a user
 * the wallet itself counts as the owner. A caller that knows only the wallet
 * does not undo what another one said about its user.
 */
export function noteRelayOwner(
  connectionString: string,
  owner: { userId?: string | null; walletId?: string | null }
): void {
  const known = owner.userId ?? owners.get(connectionString) ?? owner.walletId
  if (known) remember(owners, connectionString, known)
}

/**
 * Every address of a host, in both families. Goes on to the next nameserver
 * when one is silent (the resolver does that) or answers with a failure (it
 * does not), as the system resolver would.
 */
async function queryDns(resolver: Resolver, host: string): Promise<string[]> {
  let servers = resolver.getServers()
  for (;;) {
    const answers = await Promise.allSettled([
      resolver.resolve4(host),
      resolver.resolve6(host)
    ])
    const found = answers.flatMap(answer =>
      answer.status === 'fulfilled' ? answer.value : []
    )
    const errors = answers.map(answer =>
      answer.status === 'rejected' ? answer.reason?.code : null
    )
    const askNext =
      (errors.includes('ESERVFAIL') || errors.includes('EREFUSED')) &&
      !errors.includes('ECANCELLED') // the deadline has passed
    if (found.length > 0 || !askNext || servers.length < 2) return found
    servers = servers.slice(1)
    resolver.setServers(servers)
  }
}

function remember<T>(cache: Map<string, T>, host: string, entry: T): void {
  cache.delete(host)
  cache.set(host, entry)
  if (cache.size > MAX_CHECKED_HOSTS) cache.delete(cache.keys().next().value!)
}

/** The addresses that passed last, while they may stand in for an answer. */
function recentlyPassed(host: string): string[] | null {
  const last = lastPassed.get(host)
  return last && Date.now() - last.at < STALE_TTL_MS ? last.addresses : null
}

/**
 * The public addresses of a relay host, or a `RelayRefusedError`. Without an
 * answer, the addresses that passed in the last ten minutes are used; without
 * those the name is refused.
 *
 * Uses its own resolver, whose queries can be cancelled at the deadline, not
 * `dns.lookup`. Names that exist only in `/etc/hosts` are not found. Those are
 * private addresses, which need the opt-out anyway.
 *
 * @param owner whose wallet asks: five lookups at once each.
 */
export function resolvePublicRelay(
  rawHost: string,
  owner = NO_OWNER
): Promise<string[]> {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) {
    return isPrivateNetworkAddress(host)
      ? Promise.reject(refusedPrivate())
      : Promise.resolve([host])
  }
  if (/(^|\.)localhost\.?$/.test(host)) {
    return Promise.reject(refusedPrivate())
  }
  const hit = checked.get(host)
  if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.addresses
  const ownPending = pendingByOwner.get(owner) ?? 0
  if (
    pendingLookups >= MAX_PENDING_LOOKUPS ||
    ownPending >=
      (owner === NO_OWNER ? MAX_PENDING_NO_OWNER : MAX_PENDING_PER_OWNER)
  ) {
    const last = recentlyPassed(host)
    return last
      ? Promise.resolve(last)
      : Promise.reject(
          new RelayRefusedError('busy', 'NWC relay lookup is busy')
        )
  }

  pendingLookups++
  pendingByOwner.set(owner, ownPending + 1)
  const resolver = new Resolver({
    timeout: SERVER_TIMEOUT_MS,
    tries: LOOKUP_TRIES
  })
  const deadline = setTimeout(() => resolver.cancel(), LOOKUP_TIMEOUT_MS)
  const addresses = queryDns(resolver, host)
    .catch((): string[] => []) // a server list the resolver does not take back
    .then(found => {
      if (found.length === 0) {
        const last = recentlyPassed(host)
        if (last) return last
        throw new RelayRefusedError('unresolved', 'NWC relay does not resolve')
      }
      if (found.some(isPrivateNetworkAddress)) {
        lastPassed.delete(host)
        throw refusedPrivate()
      }
      remember(lastPassed, host, { at: Date.now(), addresses: found })
      return found
    })
    .finally(() => {
      clearTimeout(deadline)
      pendingLookups--
      const left = (pendingByOwner.get(owner) ?? 1) - 1
      if (left > 0) pendingByOwner.set(owner, left)
      else pendingByOwner.delete(owner)
    })

  remember(checked, host, { at: Date.now(), addresses })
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
 * One private relay refuses the wallet. One that does not resolve does not, as
 * long as another does: a wallet works with one of its relays down, and each
 * socket still checks its own.
 */
function assertUsable(checks: PromiseSettledResult<string[]>[]): void {
  const refusals = checks.flatMap(check =>
    check.status === 'rejected' ? [check.reason as RelayRefusedError] : []
  )
  const refused =
    refusals.find(refusal => refusal.reason === 'private') ??
    (refusals.length === checks.length ? refusals[0] : undefined)
  if (refused) throw refused
}

/**
 * Throws `RelayRefusedError` when a relay of the connection string is on a
 * private network, or when none of them can be resolved. Runs before each use of a wallet, not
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
  const owner = owners.get(connectionString)
  assertUsable(
    await Promise.allSettled(hosts.map(host => resolvePublicRelay(host, owner)))
  )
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
  pinnedDispatcher = new Agent({
    connect: { lookup: pinnedLookup },
    // With NODE_USE_ENV_PROXY the class sends connections through the proxy,
    // which resolves the name itself. Relay sockets always dial directly.
    noProxy: '*'
  })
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
  lastPassed.clear()
  owners.clear()
}
