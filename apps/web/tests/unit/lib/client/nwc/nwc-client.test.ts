import { afterEach, describe, expect, it, vi } from 'vitest'
import { NWCClient } from '@getalby/sdk'
import {
  closeAllNwcClients,
  closeNwcClient,
  getNwcClient
} from '@/lib/client/nwc/nwc-client'

// The real SDK class: building a client parses the URI but opens no socket
// until the first request, so nothing here touches the network.
const pubkey = (n: number) => `a${n}`.repeat(32)
const uri = (n: number) =>
  `nostr+walletconnect://${pubkey(n)}?relay=wss://relay.example.com&secret=${'f'.repeat(64)}`

const close = vi.spyOn(NWCClient.prototype, 'close')

afterEach(() => {
  close.mockReset()
  closeAllNwcClients()
  close.mockClear()
})

describe('getNwcClient', () => {
  it('hands back the same client for the same connection string', async () => {
    const first = await getNwcClient(uri(1))
    const second = await getNwcClient(uri(1))

    expect(first).toBeInstanceOf(NWCClient)
    expect(second).toBe(first)
  })

  it('keeps one client per wallet so a request never goes to another wallet', async () => {
    const a = await getNwcClient(uri(1))
    const b = await getNwcClient(uri(2))

    expect(b).not.toBe(a)
    expect(a.walletPubkey).toBe(pubkey(1))
    expect(b.walletPubkey).toBe(pubkey(2))
  })

  it('rejects a malformed connection string and caches nothing for it', async () => {
    await expect(getNwcClient('not a wallet uri')).rejects.toThrow()
    await expect(getNwcClient('not a wallet uri')).rejects.toThrow()

    closeNwcClient('not a wallet uri')
    expect(close).not.toHaveBeenCalled()
  })

  // BUG: two callers that ask for the same uncached wallet in the same tick
  // (two hooks mounting together) each build a client, because the cache is
  // only written after `await loadSdk()`. The second overwrites the first,
  // which can then never be closed: its relay socket outlives logout.
  // Correct: concurrent first calls share one client.
  it.fails(
    'shares one client between concurrent first calls for the same wallet',
    async () => {
      const [a, b] = await Promise.all([
        getNwcClient(uri(3)),
        getNwcClient(uri(3))
      ])

      expect(a).toBe(b)
    }
  )
})

describe('closeNwcClient', () => {
  it('closes the wallet connection and opens a new one on the next use', async () => {
    const first = await getNwcClient(uri(1))

    closeNwcClient(uri(1))

    expect(close).toHaveBeenCalledOnce()
    expect(close.mock.contexts[0]).toBe(first)
    expect(await getNwcClient(uri(1))).not.toBe(first)
  })

  it('leaves other wallets connected', async () => {
    const other = await getNwcClient(uri(2))
    await getNwcClient(uri(1))

    closeNwcClient(uri(1))

    expect(close).toHaveBeenCalledOnce()
    expect(await getNwcClient(uri(2))).toBe(other)
  })

  it('does nothing for a wallet that was never opened', () => {
    expect(() => closeNwcClient(uri(9))).not.toThrow()
    expect(close).not.toHaveBeenCalled()
  })

  it('forgets a client whose close throws, so logout cannot be blocked by a dead socket', async () => {
    const first = await getNwcClient(uri(1))
    close.mockImplementationOnce(() => {
      throw new Error('socket already closed')
    })

    expect(() => closeNwcClient(uri(1))).not.toThrow()
    expect(await getNwcClient(uri(1))).not.toBe(first)
  })
})

describe('closeAllNwcClients', () => {
  it('closes every wallet connection even when one of them throws', async () => {
    const a = await getNwcClient(uri(1))
    const b = await getNwcClient(uri(2))
    close.mockImplementationOnce(() => {
      throw new Error('socket already closed')
    })

    expect(() => closeAllNwcClients()).not.toThrow()

    expect(close.mock.contexts).toEqual([a, b])
    expect(await getNwcClient(uri(1))).not.toBe(a)
    expect(await getNwcClient(uri(2))).not.toBe(b)
  })
})
