import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { NWCClient as NWCClientT } from '@getalby/sdk'
import { isPrivateNetworkAddress } from '@/lib/proxy/lnurl'

type SdkModule = typeof import('@getalby/sdk')

/**
 * Each cached client holds open relay sockets, so the cache is an LRU: past
 * this many connection strings the least recently used client is closed.
 */
export const MAX_CACHED_NWC_CLIENTS = 200

let sdkPromise: Promise<SdkModule> | null = null
// Map iteration order is insertion order; a hit re-inserts, so the first key
// is always the least recently used.
const clients = new Map<string, NWCClientT>()
const clientCreations = new Map<string, Promise<NWCClientT>>()

function loadSdk(): Promise<SdkModule> {
  if (!sdkPromise) sdkPromise = import('@getalby/sdk')
  return sdkPromise
}

const RELAY_LOOKUP_TIMEOUT_MS = 5000
// Real connection strings name one to three relays.
const MAX_RELAY_HOSTS = 5
const MAX_PENDING_LOOKUPS = 32

/**
 * Lookups still running, by host. `dns.lookup` cannot be cancelled and runs on
 * a four-thread pool the whole process shares, so a lookup outlives the
 * deadline of whoever asked for it. It stays here until it settles: a retry
 * joins it instead of queueing another, and past the cap a new name is refused
 * rather than piled up behind slow ones.
 *
 * ponytail: one cap for every wallet. Enough slow names from one owner make
 * other new wallets wait for the queue to drain (existing connections are not
 * touched); a per-owner share is the upgrade if that is ever abused.
 */
const pendingLookups = new Map<string, Promise<string[]>>()

function resolveRelayHost(host: string): Promise<string[]> {
  if (isIP(host)) return Promise.resolve([host])
  let found = pendingLookups.get(host)
  if (!found) {
    if (pendingLookups.size >= MAX_PENDING_LOOKUPS) {
      return Promise.reject(new Error('NWC relay lookup is busy'))
    }
    found = lookup(host, { all: true })
      .then(
        list => list.map(item => item.address),
        () => []
      )
      .finally(() => pendingLookups.delete(host))
    pendingLookups.set(host, found)
  }
  return found
}

/**
 * A connection string names its own relays, and whoever adds a wallet picks
 * them. Left unchecked, a relay URL on a private network makes this server
 * open a socket (an HTTP upgrade request, path included) to a host only it can
 * reach. Throws when any relay is, or resolves to, a private address, unless
 * the operator runs a relay there (`NWC_ALLOW_PRIVATE_RELAYS=true`).
 *
 * A name that does not resolve passes: there is nothing to connect to. Whoever
 * owns the names also decides how many there are and how slowly they answer,
 * so the work is bounded: at most MAX_RELAY_HOSTS hosts, resolved once each,
 * together, and a check that outlasts the deadline refuses the wallet.
 *
 * ponytail: check-then-connect, the socket resolves the name again. A relay
 * whose DNS answer changes between the two gets through; closing that needs a
 * pinned lookup inside the relay socket, which the SDK does not expose.
 */
export async function assertPublicRelays(
  connectionString: string
): Promise<void> {
  if (process.env.NWC_ALLOW_PRIVATE_RELAYS?.trim().toLowerCase() === 'true') {
    return
  }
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

  if (hosts.size > MAX_RELAY_HOSTS) {
    throw new Error(
      `NWC connection string names more than ${MAX_RELAY_HOSTS} relays.`
    )
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const refused = await Promise.race([
    Promise.all(
      [...hosts].map(host =>
        resolveRelayHost(host).then(addresses =>
          addresses.some(isPrivateNetworkAddress) ? host : null
        )
      )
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

/**
 * True when the wallet itself answered with a NIP-47 error. Checked against
 * the SDK class from the same lazy load the clients come from: comparing the
 * class *name* fails in production, where the bundle minifies it.
 */
export async function isNip47WalletError(error: unknown): Promise<boolean> {
  try {
    return error instanceof (await loadSdk()).Nip47WalletError
  } catch {
    return false
  }
}

/**
 * Server-side mirror of `lib/client/nwc/nwc-client.ts` — memoises one
 * `NWCClient` per connection string so a long-running server (Node, Vercel
 * fluid compute, etc.) doesn't pay the relay-handshake cost on every
 * request. Lambda-style cold starts naturally reset the cache.
 *
 * Tests can `vi.mock('@getalby/sdk', …)` to swap the underlying class.
 */
export async function getServerNwcClient(
  connectionString: string
): Promise<NWCClientT> {
  const cached = clients.get(connectionString)
  if (cached) {
    clients.delete(connectionString)
    clients.set(connectionString, cached)
    return cached
  }

  const pending = clientCreations.get(connectionString)
  if (pending) return pending

  const creation = assertPublicRelays(connectionString)
    .then(loadSdk)
    .then(({ NWCClient }) => {
      const existing = clients.get(connectionString)
      if (existing) return existing
      const client = new NWCClient({ nostrWalletConnectUrl: connectionString })
      clients.set(connectionString, client)
      if (clients.size > MAX_CACHED_NWC_CLIENTS) {
        closeServerNwcClient(clients.keys().next().value!)
      }
      return client
    })
    .finally(() => {
      if (clientCreations.get(connectionString) === creation) {
        clientCreations.delete(connectionString)
      }
    })
  clientCreations.set(connectionString, creation)
  return creation
}

/**
 * Close + forget the client for a connection string. Call when a
 * `RemoteWallet` is revoked or its connection URI rotates, so dangling relay
 * subscriptions don't linger.
 */
export function closeServerNwcClient(connectionString: string): void {
  const existing = clients.get(connectionString)
  if (!existing) return
  try {
    existing.close()
  } catch {
    // best-effort — already torn down or transport-dead is fine
  }
  clients.delete(connectionString)
}

/** Tear down every cached client. Used by tests + graceful shutdown. */
export function closeAllServerNwcClients(): void {
  for (const [, client] of clients) {
    try {
      client.close()
    } catch {
      // ignore
    }
  }
  clients.clear()
}
