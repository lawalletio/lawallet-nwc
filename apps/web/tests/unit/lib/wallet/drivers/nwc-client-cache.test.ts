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

// The real resolver unless a test swaps it for a slow one.
const dns = vi.hoisted(() => ({
  lookup: vi.fn(),
  real: (() => {}) as (...args: unknown[]) => unknown
}))
vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  dns.real = actual.lookup as typeof dns.real
  dns.lookup.mockImplementation(dns.real)
  return { ...actual, lookup: dns.lookup }
})

import {
  closeAllServerNwcClients,
  getServerNwcClient,
  MAX_CACHED_NWC_CLIENTS
} from '@/lib/wallet/drivers/nwc-client-cache'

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

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    'ws://127.0.0.1:7777',
    'ws://10.0.0.5/admin?reboot=1',
    'ws://169.254.169.254/latest',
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

  it('opens a relay on a public address', async () => {
    const url = nwc('wss://93.184.216.34')
    expect(await getServerNwcClient(url)).toMatchObject({ url })
  })

  it('refuses more than five relay hosts without resolving any', async () => {
    const lookupSpy = dns.lookup
    lookupSpy.mockClear()
    const relays = Array.from(
      { length: 6 },
      (_, i) => `relay=${encodeURIComponent(`wss://many${i}.example`)}`
    ).join('&')

    await expect(
      getServerNwcClient(
        `nostr+walletconnect://${'a'.repeat(64)}?${relays}&secret=${'b'.repeat(64)}`
      )
    ).rejects.toThrow('more than 5 relays')
    expect(lookupSpy).not.toHaveBeenCalled()
  })

  it('bounds the lookups left running by slow names', async () => {
    vi.useFakeTimers()
    const lookupSpy = dns.lookup
    lookupSpy.mockClear()
    lookupSpy.mockImplementation(() => new Promise(() => {}))
    const slow = (wallet: number) =>
      `nostr+walletconnect://${'a'.repeat(64)}?${Array.from(
        { length: 5 },
        (_, i) =>
          `relay=${encodeURIComponent(`wss://slow${wallet}-${i}.example`)}`
      ).join('&')}&secret=${String(wallet).padStart(64, 'c')}`

    try {
      const checks = Array.from({ length: 8 }, (_, wallet) =>
        getServerNwcClient(slow(wallet)).then(
          () => 'opened',
          (error: Error) => error.message
        )
      )
      await vi.advanceTimersByTimeAsync(5000)
      const outcomes = await Promise.all(checks)

      // Forty names asked for, 32 lookups at most; the rest are refused.
      expect(lookupSpy.mock.calls.length).toBeLessThanOrEqual(32)
      expect(outcomes).toContain('NWC relay lookup timed out')
      expect(outcomes.at(-1)).toBe('NWC relay lookup is busy')

      // A retry of the first wallet joins the lookups already out.
      const before = lookupSpy.mock.calls.length
      const retry = getServerNwcClient(slow(0)).then(
        () => 'opened',
        (error: Error) => error.message
      )
      await vi.advanceTimersByTimeAsync(5000)
      expect(await retry).toBe('NWC relay lookup timed out')
      expect(lookupSpy.mock.calls.length).toBe(before)
    } finally {
      vi.useRealTimers()
      dns.lookup.mockImplementation(dns.real)
    }
  })
})
