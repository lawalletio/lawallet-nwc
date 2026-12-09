import { beforeEach, describe, expect, it, vi } from 'vitest'

type CloseReason = { url: string; reason: string }

const relay = vi.hoisted(() => ({
  events: [] as Array<{
    created_at: number
    tags: string[][]
    content: string
  }>,
  reasons: [] as CloseReason[],
  published: [] as unknown[]
}))

vi.mock('nostr-tools/pool', () => ({
  SimplePool: class {
    subscribeEose(
      _relays: string[],
      _filter: unknown,
      params: {
        onevent: (e: unknown) => void
        onclose: (r: CloseReason[]) => void
      }
    ) {
      relay.events.forEach(e => params.onevent(e))
      params.onclose(relay.reasons)
    }
    publish(relays: string[], event: unknown) {
      relay.published.push(event)
      return relays.map(() => Promise.resolve('ok'))
    }
    close() {}
  }
}))

import { fetchIdentityClaims, setNip05Claim } from '@/lib/client/nostr-publish'

const EOSE = 'closed automatically on eose'

beforeEach(() => {
  relay.events = []
  relay.reasons = []
  relay.published = []
})

describe('fetchIdentityClaims', () => {
  it('throws when no relay answered, so "unknown" never reads as "empty"', async () => {
    relay.reasons = [{ url: 'wss://a', reason: 'connection failed' }]
    await expect(fetchIdentityClaims('pk')).rejects.toThrow(
      'No Nostr relay answered'
    )
  })

  it('returns null when a relay answered with nothing', async () => {
    relay.reasons = [
      { url: 'wss://a', reason: 'connection failed' },
      { url: 'wss://b', reason: EOSE }
    ]
    await expect(fetchIdentityClaims('pk')).resolves.toBeNull()
  })

  it('returns the newest event across relays', async () => {
    relay.reasons = [{ url: 'wss://a', reason: EOSE }]
    relay.events = [
      { created_at: 1, tags: [], content: '' },
      { created_at: 5, tags: [], content: 'new' },
      { created_at: 3, tags: [], content: '' }
    ]
    expect((await fetchIdentityClaims('pk'))?.content).toBe('new')
  })
})

describe('setNip05Claim', () => {
  it('merges into the existing claims and signs after the latest event', async () => {
    const later = Math.floor(Date.now() / 1000) + 1000
    relay.reasons = [{ url: 'wss://a', reason: EOSE }]
    relay.events = [
      { created_at: later, tags: [['i', 'github:bob', 'g']], content: '' }
    ]
    const signer = {
      getPublicKey: async () => 'pk',
      signEvent: vi.fn(async (t: object) => ({ ...t, pubkey: 'pk' }))
    }
    const onSigned = vi.fn()

    const signed = await setNip05Claim(
      signer as never,
      'bob@example.com',
      true,
      {
        onSigned
      }
    )

    expect(signed?.kind).toBe(10011)
    expect(signed?.tags).toEqual([
      ['i', 'github:bob', 'g'],
      ['i', 'nip05:example.com', 'bob']
    ])
    expect(signed?.created_at).toBe(later + 1)
    expect(onSigned).toHaveBeenCalledOnce()
    expect(relay.published).toEqual([signed])
  })

  it('does not sign anything when the relays cannot be read', async () => {
    relay.reasons = [{ url: 'wss://a', reason: 'connection timed out' }]
    const signer = { getPublicKey: async () => 'pk', signEvent: vi.fn() }
    await expect(
      setNip05Claim(signer as never, 'bob@example.com', true)
    ).rejects.toThrow()
    expect(signer.signEvent).not.toHaveBeenCalled()
  })

  it('removes only the nip05 claim and keeps every other one', async () => {
    relay.reasons = [{ url: 'wss://a', reason: EOSE }]
    relay.events = [
      {
        created_at: 1,
        tags: [
          ['i', 'github:bob', 'g'],
          ['i', 'nip05:example.com', 'bob'],
          ['i', 'nip05:other.com', 'bob']
        ],
        content: ''
      }
    ]
    const signer = {
      getPublicKey: async () => 'pk',
      signEvent: vi.fn(async (t: object) => ({ ...t, pubkey: 'pk' }))
    }

    const signed = await setNip05Claim(
      signer as never,
      'bob@example.com',
      false
    )

    expect(signed?.tags).toEqual([
      ['i', 'github:bob', 'g'],
      ['i', 'nip05:other.com', 'bob']
    ])
  })

  it('signs nothing when the event already matches', async () => {
    relay.reasons = [{ url: 'wss://a', reason: EOSE }]
    relay.events = [
      { created_at: 1, tags: [['i', 'github:bob', 'g']], content: '' }
    ]
    const signer = { getPublicKey: async () => 'pk', signEvent: vi.fn() }

    await expect(
      setNip05Claim(signer as never, 'bob@example.com', false)
    ).resolves.toBeNull()
    expect(signer.signEvent).not.toHaveBeenCalled()
    expect(relay.published).toEqual([])
  })
})
