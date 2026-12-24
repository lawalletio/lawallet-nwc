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
})
