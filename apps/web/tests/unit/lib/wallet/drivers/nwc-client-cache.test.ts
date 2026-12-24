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

const dns = vi.hoisted(() => ({ asked: 0, cancelled: 0 }))
vi.mock('node:dns/promises', () => {
  // `slow*` never answers; every other name is public.
  class Resolver {
    private giveUp: (() => void)[] = []
    resolve4(host: string) {
      dns.asked++
      if (!host.startsWith('slow')) return Promise.resolve(['93.184.216.34'])
      return new Promise((_, reject) =>
        this.giveUp.push(() => reject(new Error('ECANCELLED')))
      )
    }
    resolve6() {
      return Promise.reject(new Error('ENODATA'))
    }
    cancel() {
      dns.cancelled++
      for (const reject of this.giveUp) reject()
    }
  }
  return { Resolver, lookup: vi.fn(), default: { Resolver, lookup: vi.fn() } }
})

import {
  closeAllServerNwcClients,
  getServerNwcClient,
  MAX_CACHED_NWC_CLIENTS
} from '@/lib/wallet/drivers/nwc-client-cache'

import {
  resetRelayGuardForTests,
  type RelayRefusedError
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
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it.each([
    'ws://127.0.0.1:7777',
    'ws://10.0.0.5/admin?reboot=1',
    'ws://169.254.169.254/latest',
    'ws://[::1]:7777'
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

  it('asks about a relay once for as long as a passed check is reused', async () => {
    const url = nwc('wss://relay.example')
    await getServerNwcClient(url)
    await getServerNwcClient(url)
    expect(dns.asked).toBe(1)
  })

  it('cancels a slow lookup after two seconds, and has 64 out at most', async () => {
    vi.useFakeTimers()
    const outcomes = Array.from({ length: 70 }, (_, i) =>
      getServerNwcClient(nwc(`wss://slow${i}.example`)).then(
        () => 'opened',
        (error: RelayRefusedError) => error.reason
      )
    )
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
