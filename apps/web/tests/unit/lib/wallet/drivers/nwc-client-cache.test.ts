import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const closed = vi.hoisted(() => [] as string[])

vi.mock('@getalby/sdk', () => {
  class FakeNWCClient {
    url: string
    constructor(opts: { nostrWalletConnectUrl: string }) {
      this.url = opts.nostrWalletConnectUrl
    }
    close() {
      closed.push(this.url)
    }
  }
  return { NWCClient: FakeNWCClient }
})

const dns = vi.hoisted(() => ({ asked: 0, cancelled: 0, down: false }))
vi.mock('node:dns/promises', () => {
  // `slow*` never answers, `gone*` has no address, `lag*` takes 30 ms; every
  // other name is public.
  class Resolver {
    private giveUp: (() => void)[] = []
    resolve4(host: string) {
      dns.asked++
      if (dns.down || host.startsWith('gone')) {
        return Promise.reject(new Error('ENOTFOUND'))
      }
      if (host.startsWith('lag')) {
        return new Promise(resolve =>
          setTimeout(() => resolve(['93.184.216.34']), 30)
        )
      }
      if (!host.startsWith('slow')) return Promise.resolve(['93.184.216.34'])
      return new Promise((_, reject) =>
        this.giveUp.push(() => reject(new Error('ECANCELLED')))
      )
    }
    resolve6() {
      return Promise.reject(new Error('ENODATA'))
    }
    getServers = () => ['192.0.2.53']
    setServers = () => {}
    cancel() {
      dns.cancelled++
      for (const reject of this.giveUp) reject()
    }
  }
  return { Resolver, lookup: vi.fn(), default: { Resolver, lookup: vi.fn() } }
})

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return { ...actual, logger: { warn } }
})

import {
  closeAllServerNwcClients,
  getServerNwcClient,
  MAX_CACHED_NWC_CLIENTS
} from '@/lib/wallet/drivers/nwc-client-cache'

import { driverForWallet } from '@/lib/wallet/drivers'
import {
  noteRelayOwner,
  resetRelayGuardForTests,
  resolvePublicRelay,
  assertSavableRelays,
  type RelayRefusedError,
  PublicOnlyWebSocket
} from '@/lib/wallet/relay-guard'

beforeEach(() => {
  closeAllServerNwcClients()
  closed.length = 0
})

describe('getServerNwcClient LRU', () => {
  it('memoises one client per connection string', async () => {
    const a = await getServerNwcClient('conn-a')
    expect(await getServerNwcClient('conn-a')).toBe(a)
  })

  it('closes the least recently used client past the cap', async () => {
    for (let i = 0; i < MAX_CACHED_NWC_CLIENTS; i++) {
      await getServerNwcClient(`conn-${i}`)
    }
    // Touch conn-0 so conn-1 becomes the least recently used.
    const first = await getServerNwcClient('conn-0')
    await getServerNwcClient('conn-new')

    expect(closed).toEqual(['conn-1'])
    expect(await getServerNwcClient('conn-0')).toBe(first)
    // An evicted string gets a fresh client, which pushes out the next oldest.
    await getServerNwcClient('conn-1')
    expect(closed).toEqual(['conn-1', 'conn-2'])
  })
})

describe('getServerNwcClient relay check', () => {
  const nwc = (relay: string) =>
    `nostr+walletconnect://${'a'.repeat(64)}?relay=${encodeURIComponent(relay)}&secret=${'b'.repeat(64)}`

  beforeEach(() => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    resetRelayGuardForTests()
    dns.asked = dns.cancelled = 0
    dns.down = false
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    // Lets every lookup end, so the next test finds all the places free.
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10_000)
    vi.useRealTimers()
  })

  it.each([
    'ws://127.0.0.1:7777',
    'ws://10.0.0.5',
    'ws://169.254.169.254',
    'ws://[::1]:7777',
    'ws://localhost:7777'
  ])('refuses a relay on a private network: %s', async relay => {
    await expect(getServerNwcClient(nwc(relay))).rejects.toThrow(
      'is on a private network'
    )
    // A refused string is not cached as a client or left as a pending creation.
    await expect(getServerNwcClient(nwc(relay))).rejects.toThrow(
      'is on a private network'
    )
  })

  it('opens it when the operator runs a relay there', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'true')
    const url = nwc('ws://127.0.0.1:7777')
    expect(await getServerNwcClient(url)).toMatchObject({ url })
  })

  it('logs why, with the setting that allows it', async () => {
    warn.mockClear()
    await getServerNwcClient(nwc('ws://10.0.0.5')).catch(() => {})
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { reason: 'private' },
      expect.stringContaining('NWC_ALLOW_PRIVATE_RELAYS=true')
    )
  })

  it('opens a relay on a public address', async () => {
    const url = nwc('wss://93.184.216.34')
    expect(await getServerNwcClient(url)).toMatchObject({ url })
  })

  it('refuses more than five relay hosts without resolving any', async () => {
    const relays = Array.from(
      { length: 6 },
      (_, i) => `relay=${encodeURIComponent(`wss://many${i}.example`)}`
    ).join('&')

    await expect(
      getServerNwcClient(
        `nostr+walletconnect://${'a'.repeat(64)}?${relays}&secret=${'b'.repeat(64)}`
      )
    ).rejects.toThrow('more than 5 relays')
    expect(dns.asked).toBe(0)
  })

  it('opens a wallet while one of its relays can be used', async () => {
    const two = (a: string, b: string) =>
      `${nwc(a)}&relay=${encodeURIComponent(b)}`
    for (const other of ['wss://gone.example', 'ws://10.0.0.5']) {
      const url = two(other, 'wss://relay.example')
      expect(await getServerNwcClient(url)).toMatchObject({ url })
    }
    await expect(
      getServerNwcClient(two('wss://gone.example', 'wss://gone2.example'))
    ).rejects.toMatchObject({ reason: 'unresolved' })
    await expect(
      getServerNwcClient(two('wss://gone.example', 'ws://10.0.0.5'))
    ).rejects.toMatchObject({ reason: 'private' })
    // Saving one is refused all the same.
    await expect(
      assertSavableRelays(two('wss://relay.example', 'ws://10.0.0.5'))
    ).rejects.toThrow('private network')
    await assertSavableRelays(two('wss://relay.example', 'wss://gone.example'))
  })

  it('keeps a wallet working for ten minutes when DNS stops answering', async () => {
    vi.useFakeTimers()
    const url = nwc('wss://relay.example')
    const client = await getServerNwcClient(url)
    dns.down = true
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(await getServerNwcClient(url)).toBe(client)
    expect(dns.asked).toBe(2) // it did ask again

    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await expect(getServerNwcClient(url)).rejects.toMatchObject({
      reason: 'unresolved'
    })
  })

  it('never lets a relay socket go through a proxy from the environment', async () => {
    await fetch('data:,') // Node installs its dispatcher on first use
    const installed = (globalThis as unknown as Record<symbol, object>)[
      Symbol.for('undici.globalDispatcher.1')
    ]
    const built: object[] = []
    Object.defineProperty(installed, 'constructor', {
      configurable: true,
      value: class {
        constructor(options: object) {
          built.push(options)
        }
      }
    })
    vi.resetModules()
    const guard = await import('@/lib/wallet/relay-guard')
    try {
      new guard.PublicOnlyWebSocket('ws://relay.example')
    } catch {
      // Not a dispatcher a socket can use: only its options matter here.
    } finally {
      delete (installed as { constructor?: unknown }).constructor
    }
    expect(built).toEqual([expect.objectContaining({ noProxy: '*' })])
  })

  it.each(['ws://10.0.0.5', 'ws://[::1]:7777'])(
    'never dials %s, which needs no lookup',
    url => {
      expect(() => new PublicOnlyWebSocket(url)).toThrow('private network')
    }
  )

  it('uses the last public addresses when no lookup can be made', async () => {
    vi.useFakeTimers()
    const url = nwc('wss://relay.example')
    const client = await getServerNwcClient(url)
    await vi.advanceTimersByTimeAsync(60_000)
    const slow = Array.from({ length: 64 }, (_, i) => {
      const other = nwc(`wss://slow${i}.example`)
      noteRelayOwner(other, { userId: null, walletId: `wallet-${i}` })
      return getServerNwcClient(other).catch(() => {})
    })
    const asked = dns.asked
    expect(await getServerNwcClient(url)).toBe(client)
    expect(dns.asked).toBe(asked)
    await vi.advanceTimersByTimeAsync(2000)
    await Promise.all(slow)
  })

  describe('with one owner whose relays never answer', () => {
    const stored = (id: string, userId: string | null, relay: string) => {
      const { config } = driverForWallet({
        id,
        userId,
        type: 'NWC',
        config: { connectionString: nwc(relay), mode: 'RECEIVE' }
      })
      return (config as { connectionString: string }).connectionString
    }
    /** Eight wallets, one slow relay each. */
    const useSlowWallets = (userId: string | null) =>
      Array.from({ length: 8 }, (_, i) =>
        getServerNwcClient(
          stored(`slow-${i}`, userId, `wss://slow${i}.example`)
        ).then(
          () => 'opened',
          (error: RelayRefusedError) => error.reason
        )
      )

    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('stops that owner at five lookups and nobody else', async () => {
      const slow = useSlowWallets('user-slow')
      await expect(
        getServerNwcClient(stored('new', 'user-new', 'wss://relay.example'))
      ).resolves.toBeDefined()

      await vi.advanceTimersByTimeAsync(2000)
      const reasons = await Promise.all(slow)
      expect(reasons.filter(reason => reason === 'unresolved')).toHaveLength(5)
      expect(reasons.filter(reason => reason === 'busy')).toHaveLength(3)

      // Their places are free again.
      await expect(
        getServerNwcClient(stored('late', 'user-slow', 'wss://late.example'))
      ).resolves.toBeDefined()
    })

    it('makes its other lookups wait for a place, and only its own', async () => {
      const open = (id: string, userId: string, relay: string) =>
        getServerNwcClient(stored(id, userId, relay)).then(
          () => 'opened',
          (error: RelayRefusedError) => error.reason
        )
      const many = Array.from({ length: 12 }, (_, i) =>
        open(`lag-${i}`, 'user-1', `wss://lag${i}.example`)
      )
      expect(dns.asked).toBe(5)
      await vi.advanceTimersByTimeAsync(100) // three rounds of 30 ms
      expect(await Promise.all(many)).toEqual(Array(12).fill('opened'))

      const slow = useSlowWallets('user-slow')
      // Waiting, so nobody else may be handed this one.
      const waits = open('waits', 'user-slow', 'wss://relay.example')
      const other = open('other', 'user-2', 'wss://relay.example')
      await vi.advanceTimersByTimeAsync(0)
      expect(await other).toBe('opened')
      await vi.advanceTimersByTimeAsync(4000)
      expect(await waits).toBe('opened') // known by the time a place is free
      await Promise.all(slow)
      // Every place is free again: five go out at once.
      dns.asked = 0
      useSlowWallets('user-slow')
      expect(dns.asked).toBe(5)
    })

    it('lets 32 of them wait and refuses the next at once', async () => {
      const outcomes: string[] = []
      for (let i = 0; i < 38; i++) {
        const url = stored(`slow-${i}`, 'user-slow', `wss://slow${i}.example`)
        getServerNwcClient(url).catch((error: RelayRefusedError) =>
          outcomes.push(error.reason)
        )
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(outcomes).toEqual(['busy'])
      // The rest have an answer after the same two seconds, not after a queue.
      await vi.advanceTimersByTimeAsync(2000)
      expect(outcomes).toHaveLength(38)
    })

    it("does not stop that owner's wallet that already works", async () => {
      const url = stored('works', 'user-slow', 'wss://relay.example')
      const client = await getServerNwcClient(url)
      await vi.advanceTimersByTimeAsync(31_000) // past the reuse of its check
      const slow = useSlowWallets('user-slow')
      const asked = dns.asked

      expect(await getServerNwcClient(url)).toBe(client)
      expect(dns.asked).toBe(asked) // no lookup was free: the last addresses
      expect(closed).toEqual([])
      await vi.advanceTimersByTimeAsync(2000)
      await Promise.all(slow)
    })

    it('counts per wallet when the user is not known, and keeps a known user', async () => {
      const slow = useSlowWallets(null)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await Promise.all(slow)).toEqual(Array(8).fill('unresolved'))

      useSlowWallets('user-slow')
      await vi.advanceTimersByTimeAsync(2000)
      const again = useSlowWallets(null)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await Promise.all(again)).toContain('busy')
    })

    it('stops neither the proxy wallet nor a new one when sockets fill their half', async () => {
      const sockets = Array.from({ length: 40 }, (_, i) =>
        resolvePublicRelay(`slow${i}.example`).then(
          () => 'opened',
          (error: RelayRefusedError) => error.reason
        )
      )
      // The proxy wallet has no owner; the other is known only by its id.
      await expect(
        getServerNwcClient(nwc('wss://proxy.example'))
      ).resolves.toBeDefined()
      await expect(
        getServerNwcClient(stored('by-id', null, 'wss://relay.example'))
      ).resolves.toBeDefined()

      await vi.advanceTimersByTimeAsync(2000)
      const reasons = await Promise.all(sockets)
      expect(reasons.filter(reason => reason === 'unresolved')).toHaveLength(32)
      expect(reasons.filter(reason => reason === 'busy')).toHaveLength(8)
    })
  })

  it('asks about a relay once for as long as a passed check is reused', async () => {
    const url = nwc('wss://relay.example')
    await getServerNwcClient(url)
    await getServerNwcClient(url)
    expect(dns.asked).toBe(1)
  })

  it('cancels a slow lookup after two seconds, and has 64 out at most', async () => {
    vi.useFakeTimers()
    const outcomes = Array.from({ length: 70 }, (_, i) => {
      const url = nwc(`wss://slow${i}.example`)
      noteRelayOwner(url, { userId: null, walletId: `wallet-${i}` })
      return getServerNwcClient(url).then(
        () => 'opened',
        (error: RelayRefusedError) => error.reason
      )
    })
    await vi.advanceTimersByTimeAsync(2000)
    const reasons = await Promise.all(outcomes)

    expect(reasons.filter(reason => reason === 'unresolved')).toHaveLength(64)
    expect(reasons.filter(reason => reason === 'busy')).toHaveLength(6)
    expect(dns.cancelled).toBe(64)
    // Their places are free again.
    await expect(
      getServerNwcClient(nwc('wss://relay.example'))
    ).resolves.toBeDefined()
  })
})
