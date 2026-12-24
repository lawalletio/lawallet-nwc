import { afterEach, describe, expect, it, vi } from 'vitest'

const lookup = vi.hoisted(() => vi.fn())
vi.mock('node:dns/promises', () => ({ lookup }))

import { assertPublicRelays } from '../src/nwc/private-relay'

const nwc = (...relays: string[]) =>
  `nostr+walletconnect://${'a'.repeat(64)}?${relays
    .map(relay => `relay=${encodeURIComponent(relay)}`)
    .join('&')}&secret=${'b'.repeat(64)}`

afterEach(() => {
  vi.useRealTimers()
  lookup.mockReset()
})

describe('assertPublicRelays', () => {
  it.each([
    'ws://127.0.0.1:7777',
    'ws://10.0.0.5/admin?reboot=1',
    'wss://192.168.1.1',
    'ws://169.254.169.254/latest/meta-data',
    'ws://[::1]:7777',
    'ws://[fd00::1]',
    'ws://[::ffff:10.0.0.5]'
  ])('refuses the literal private address %s', async relay => {
    await expect(assertPublicRelays(nwc(relay))).rejects.toThrow(
      'private network'
    )
    expect(lookup).not.toHaveBeenCalled()
  })

  it('refuses a name that resolves to a private address, on any relay', async () => {
    lookup.mockImplementation(async (host: string) =>
      host === 'internal.example'
        ? [
            { address: '93.184.216.34', family: 4 },
            { address: '10.1.2.3', family: 4 }
          ]
        : [{ address: '93.184.216.34', family: 4 }]
    )
    await expect(
      assertPublicRelays(
        nwc('wss://relay.example', 'wss://internal.example/v1')
      )
    ).rejects.toThrow('NWC relay internal.example is on a private network')
  })

  it('accepts public relays and names that do not resolve', async () => {
    lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    lookup.mockRejectedValueOnce(new Error('ENOTFOUND'))
    await expect(
      assertPublicRelays(nwc('wss://relay.example', 'wss://gone.example'))
    ).resolves.toBeUndefined()
    await expect(assertPublicRelays('not a url')).resolves.toBeUndefined()
  })

  it('resolves each host once, together, and gives up after five seconds', async () => {
    vi.useFakeTimers()
    // Names whose owner never answers.
    lookup.mockImplementation(() => new Promise(() => {}))
    const relays = Array.from(
      { length: 200 },
      (_, i) => `wss://r${i % 4}.example`
    )

    const outcome = expect(assertPublicRelays(nwc(...relays))).rejects.toThrow(
      'NWC relay lookup timed out'
    )
    // All four distinct hosts were asked at once, not one after another.
    expect(lookup).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(5000)
    await outcome
  })
})
