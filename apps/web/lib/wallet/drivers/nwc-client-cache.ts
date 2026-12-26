import type { NWCClient as NWCClientT } from '@getalby/sdk'
import { logger } from '@/lib/logger'
import {
  assertPublicRelays,
  privateRelaysAllowed,
  PublicOnlyWebSocket,
  RelayRefusedError
} from '@/lib/wallet/relay-guard'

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
 * True when no relay could be reached. The SDK throws this class only from the
 * connection check that runs before a request is built, so nothing was
 * published. A relay that drops later fails with another class (publish error,
 * reply timeout). `nwc-unreachable-relay.test.ts` holds the SDK to that.
 */
export async function isNip47NetworkError(error: unknown): Promise<boolean> {
  try {
    return error instanceof (await loadSdk()).Nip47NetworkError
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
  // Before every use, cached client or not: a relay name that passed once may
  // point somewhere else now. A passed check is reused for 30 s.
  try {
    await assertPublicRelays(connectionString)
  } catch (error) {
    if (error instanceof RelayRefusedError) {
      // Callers log the driver's error without its cause, and this message
      // names the setting that lifts the refusal.
      logger.warn({ reason: error.reason }, error.message)
      // Sockets already open to a relay that is private now must not stay.
      if (error.reason === 'private') closeServerNwcClient(connectionString)
    }
    throw error
  }

  const cached = clients.get(connectionString)
  if (cached) {
    clients.delete(connectionString)
    clients.set(connectionString, cached)
    return cached
  }

  const pending = clientCreations.get(connectionString)
  if (pending) return pending

  const creation = loadSdk()
    .then(({ NWCClient }) => {
      const existing = clients.get(connectionString)
      if (existing) return existing
      const client = new NWCClient({ nostrWalletConnectUrl: connectionString })
      if (!privateRelaysAllowed()) pinRelaySockets(client)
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
 * Makes every relay socket of this client a `PublicOnlyWebSocket`. The SDK
 * builds its relays itself and takes no option for the socket class, but each
 * relay goes into `pool.relays` before it connects and opens its socket with
 * its own `_WebSocket`, so the class is swapped on the way in.
 *
 * A pool of another shape is left alone (the check above still runs before
 * every use). `relay-guard-sdk.test.ts` runs the real SDK and fails when an
 * upgrade stops this from working.
 */
function pinRelaySockets(client: NWCClientT): void {
  const pool = (client as unknown as { pool?: { relays?: unknown } }).pool
  if (!(pool?.relays instanceof Map)) return
  const relays = new Map<string, { _WebSocket: unknown }>()
  const add = relays.set.bind(relays)
  relays.set = (url, relay) => {
    relay._WebSocket = PublicOnlyWebSocket
    return add(url, relay)
  }
  pool.relays = relays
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
