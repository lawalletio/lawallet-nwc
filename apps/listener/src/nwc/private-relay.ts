import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

// Same ranges web refuses for every other address a user can name
// (apps/web/lib/proxy/lnurl.ts): loopback, RFC 1918, CGNAT, link-local,
// unique-local, multicast, unspecified and documentation.
const blocked = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4]
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32]
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6')
}

function isPrivate(address: string): boolean {
  const family = isIP(address)
  // BlockList matches an IPv4-mapped IPv6 address against the IPv4 rules.
  return family !== 0 && blocked.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const RELAY_LOOKUP_TIMEOUT_MS = 5000

/**
 * A connection string names its own relays, and whoever adds a wallet picks
 * them. Left unchecked, a relay URL on a private network makes this service
 * open a socket (an HTTP upgrade request, path included) to a host only it can
 * reach. Throws when any relay is, or resolves to, a private address.
 *
 * A name that does not resolve passes: there is nothing to connect to. Hosts
 * are resolved once each, together, under one deadline, and a lookup that
 * outlasts it refuses the wallet: whoever owns the names also decides how
 * slowly they answer, and the caller is holding a connect slot.
 *
 * ponytail: check-then-connect, the socket resolves the name again. A relay
 * whose DNS answer changes between the two gets through; closing that needs a
 * pinned lookup inside the relay socket, which the SDK does not expose.
 */
export async function assertPublicRelays(
  connectionString: string
): Promise<void> {
  let relays: string[]
  try {
    relays = new URL(connectionString).searchParams.getAll('relay')
  } catch {
    return // not a URL: the SDK rejects it with its own message
  }
  const hosts = new Set<string>()
  for (const relay of relays) {
    try {
      hosts.add(new URL(relay).hostname.replace(/^\[|\]$/g, ''))
    } catch {
      // not a URL: the SDK skips or rejects it
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const refused = await Promise.race([
    Promise.all(
      [...hosts].map(async host => {
        const addresses = isIP(host)
          ? [host]
          : await lookup(host, { all: true }).then(
              found => found.map(item => item.address),
              () => []
            )
        return addresses.some(isPrivate) ? host : null
      })
    ).then(found => found.find(Boolean) ?? null),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('NWC relay lookup timed out')),
        RELAY_LOOKUP_TIMEOUT_MS
      )
    })
  ]).finally(() => clearTimeout(timer))

  if (refused) {
    throw new Error(
      `NWC relay ${refused} is on a private network. Set NWC_ALLOW_PRIVATE_RELAYS=true if you run a relay there.`
    )
  }
}
