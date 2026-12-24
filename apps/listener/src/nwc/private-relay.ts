import { Resolver } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'

/*
 * Relay names come from the wallet's owner, so this service connects only to
 * relays on public addresses.
 *
 * One function decides where a relay name may lead: `resolvePublicRelay`. The
 * check before a wallet connects calls it, and so does every socket that dials
 * a relay (`PublicOnlyWebSocket`), first connect and reconnect alike. The
 * socket connects to the addresses that function returned and to nothing else.
 *
 * apps/web/lib/wallet/relay-guard.ts is the same guard for web.
 */

// The address rules of apps/web/lib/proxy/lnurl.ts. `private-relay.test.ts`
// fails when web refuses a range this copy lets through.
const blockedNetworks = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  // Azure's platform endpoint: a public number, answered inside the host.
  ['168.63.129.16', 32],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const) {
  blockedNetworks.addSubnet(network, prefix, 'ipv4')
}
// IPv6 is the other way round: only global unicast, and the well-known NAT64
// prefix an IPv6-only network reaches IPv4 hosts through, is public at all.
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')
publicIpv6.addSubnet('64:ff9b::', 96, 'ipv6')
// Inside global unicast: benchmarking, ORCHID (two) and documentation (two).
for (const [network, prefix] of [
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['3fff::', 20]
] as const) {
  blockedNetworks.addSubnet(network, prefix, 'ipv6')
}

export function isPrivateNetworkAddress(raw: string): boolean {
  const ip = raw.toLowerCase()
  if (isIP(ip) === 4) return blockedNetworks.check(ip, 'ipv4')
  // Not an address at all, or one that only means something on this host
  // (`fe80::1%en0`): never something to connect to.
  if (isIP(ip) !== 6 || ip.includes('%')) return true
  return (
    !publicIpv6.check(ip, 'ipv6') ||
    blockedNetworks.check(ip, 'ipv6') ||
    embeddedIpv4(ip).some(v4 => blockedNetworks.check(v4, 'ipv4'))
  )
}

/**
 * The IPv4 addresses a public IPv6 address stands for. A translator or tunnel
 * delivers the packet to that IPv4 address, so it has to pass the IPv4 rules.
 */
function embeddedIpv4(ip: string): string[] {
  // The URL parser writes every form, dotted quads included, as hextets.
  const [head, tail] = new URL(`http://[${ip}]`).hostname
    .slice(1, -1)
    .split('::')
  const left = head.split(':')
  const right = tail ? tail.split(':') : []
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length
  const g = [...left, ...Array(zeros).fill('0'), ...right].map(part =>
    parseInt(part, 16)
  )
  const v4 = (hi: number, lo: number) =>
    [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.')

  const found: string[] = []
  // NAT64, 64:ff9b::/96: the last 32 bits.
  if (g[0] === 0x64) found.push(v4(g[6], g[7]))
  // 6to4, 2002::/16: right after the prefix.
  if (g[0] === 0x2002) found.push(v4(g[1], g[2]))
  // Teredo, 2001::/32: the server, then the client with its bits flipped.
  if (g[0] === 0x2001 && g[1] === 0) {
    found.push(v4(g[2], g[3]), v4(g[6] ^ 0xffff, g[7] ^ 0xffff))
  }
  // ISATAP, an interface id of [02]00:5efe:a.b.c.d under any prefix.
  if ((g[4] === 0 || g[4] === 0x200) && g[5] === 0x5efe) {
    found.push(v4(g[6], g[7]))
  }
  return found
}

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

// Under the SDK's 3 s relay connect timeout, so a slow name fails as a
// refusal and not as a connect that timed out for an unknown reason.
const LOOKUP_TIMEOUT_MS = 2000
// Per nameserver and try, so a silent first one leaves time to ask the next.
const SERVER_TIMEOUT_MS = 600
const LOOKUP_TRIES = 3
// How long a passed check is reused: a relay that serves many wallets is
// asked about once, and a relay that moved is noticed this soon.
const CHECK_TTL_MS = 30_000
// How long the last public addresses stand in when a new lookup gets no answer,
// so a DNS outage does not stop wallets that work.
const STALE_TTL_MS = 10 * 60_000
const MAX_CHECKED_HOSTS = 1000
// Real connection strings name one to three relays.
const MAX_RELAY_HOSTS = 5
// Slow names from one owner hold up only that owner's other wallets.
const MAX_PENDING_PER_OWNER = 5
const MAX_PENDING_LOOKUPS = 64
// A socket that redials serves the wallets of several owners, so all redials
// share one allowance, half of the total: the rest stays free to check wallets.
// ponytail: one allowance for every redial. Past it a redial uses the relay's
// last addresses or waits for its next attempt; count per relay if that hurts.
const REDIALS = 'redials'
const MAX_PENDING_REDIALS = 32

const refusedPrivate = (host: string) =>
  new RelayRefusedError(
    'private',
    `NWC relay ${host} is on a private network. Set NWC_ALLOW_PRIVATE_RELAYS=true if you run a relay there.`
  )

const checked = new Map<string, { at: number; addresses: Promise<string[]> }>()
/** The last answer of each host that passed, for `STALE_TTL_MS`. */
const lastPassed = new Map<string, { at: number; addresses: string[] }>()
let pendingLookups = 0
const pendingByOwner = new Map<string, number>()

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
 * @param owner whose wallet asks. Left out by a socket that dials, which only
 *   asks about a relay that already passed the check.
 */
export function resolvePublicRelay(
  rawHost: string,
  owner = REDIALS
): Promise<string[]> {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(host)) {
    return isPrivateNetworkAddress(host)
      ? Promise.reject(refusedPrivate(host))
      : Promise.resolve([host])
  }
  if (/(^|\.)localhost\.?$/.test(host)) {
    return Promise.reject(refusedPrivate(host))
  }
  const hit = checked.get(host)
  if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.addresses
  const ownPending = pendingByOwner.get(owner) ?? 0
  if (
    pendingLookups >= MAX_PENDING_LOOKUPS ||
    ownPending >=
      (owner === REDIALS ? MAX_PENDING_REDIALS : MAX_PENDING_PER_OWNER)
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
        throw new RelayRefusedError(
          'unresolved',
          `NWC relay ${host} does not resolve`
        )
      }
      if (found.some(isPrivateNetworkAddress)) {
        lastPassed.delete(host)
        throw refusedPrivate(host)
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
  // A refusal is not remembered: the next attempt asks again.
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
 * Throws `RelayRefusedError` when a relay of the wallet's connection string is
 * on a private network, or when none of them can be resolved.
 */
export async function assertPublicRelays(wallet: {
  connectionString: string
  /** Null for the operator's own proxy wallet. */
  userId: string | null
}): Promise<void> {
  const hosts = relayHosts(wallet.connectionString)
  if (hosts.length > MAX_RELAY_HOSTS) {
    throw new RelayRefusedError(
      'too_many',
      `NWC connection string names more than ${MAX_RELAY_HOSTS} relays.`
    )
  }
  assertUsable(
    await Promise.allSettled(
      hosts.map(host => resolvePublicRelay(host, wallet.userId ?? 'operator'))
    )
  )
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
    if (isIP(host) && isPrivateNetworkAddress(host)) throw refusedPrivate(host)
    super(url, { protocols, dispatcher: relayDispatcher() } as never)
  }
}

/** Test seam: forget every passed check. */
export function resetRelayGuardForTests(): void {
  checked.clear()
  lastPassed.clear()
}
