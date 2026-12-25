import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const { querySync, close } = vi.hoisted(() => ({
  querySync: vi.fn(),
  close: vi.fn()
}))

vi.mock('nostr-tools/pool', () => ({
  SimplePool: class {
    querySync = querySync
    close = close
  }
}))

import {
  __resetContactsCacheForTests,
  clearContactsCache,
  contactsActions,
  resolveNip05Profile,
  useContacts
} from '@/lib/client/contacts-store'
import { DEFAULT_NOSTR_RELAYS } from '@/lib/nostr/profile'
import { stubFetch } from '@/tests/helpers/stub-fetch'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-contacts'
const ADDRESS = 'satoshi@example.com'
const PUBKEY = 'ab'.repeat(32)
const WEEK = 7 * 24 * 60 * 60 * 1000

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

const kind0 = (content: Record<string, unknown>, created_at = 1) => ({
  pubkey: PUBKEY,
  content: JSON.stringify(content),
  created_at
})

/** NIP-05 answers `names`, relays answer `events`. */
function stubIdentity(
  names: Record<string, unknown> | null,
  events: unknown[] = [],
  relays?: Record<string, string[]>
) {
  querySync.mockResolvedValue(events)
  return stubFetch(async () =>
    names ? json({ names, relays }) : json({}, 404)
  )
}

beforeEach(() => {
  window.localStorage.clear()
  __resetContactsCacheForTests()
  querySync.mockReset()
  close.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('resolveNip05Profile', () => {
  it('asks the address host for its NIP-05 record and returns the newest profile', async () => {
    const fetchMock = stubIdentity({ satoshi: PUBKEY }, [
      kind0({ name: 'old', picture: 'https://cdn.example/old.png' }, 10),
      kind0(
        {
          display_name: 'Satoshi N',
          name: 'satoshi',
          picture: 'https://cdn.example/new.png'
        },
        20
      ),
      { pubkey: PUBKEY, content: 5, created_at: 99 },
      null
    ])

    const profile = await resolveNip05Profile(ADDRESS)

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://example.com/.well-known/nostr.json?name=satoshi'
    )
    expect(profile).toMatchObject({
      displayName: 'Satoshi N',
      name: 'satoshi',
      pubkey: PUBKEY,
      avatarUrl: 'https://cdn.example/new.png'
    })
    expect(profile?.npub).toMatch(/^npub1/)
    expect(close).toHaveBeenCalledOnce()
  })

  it('matches the NIP-05 name case-insensitively', async () => {
    stubIdentity({ Satoshi: PUBKEY }, [kind0({ name: 'satoshi' })])

    expect((await resolveNip05Profile(ADDRESS))?.pubkey).toBe(PUBKEY)
  })

  it.each(['satoshi', '@example.com', 'satoshi@'])(
    'makes no request for the incomplete address %j',
    async address => {
      const fetchMock = stubIdentity({ satoshi: PUBKEY })

      expect(await resolveNip05Profile(address)).toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['the host has no NIP-05 record', () => json({}, 404)],
    ['the answer is not JSON', () => new Response('<html></html>')],
    ['the name is not listed', () => json({ names: { alice: PUBKEY } })],
    ['the record has no names', () => json({})],
    [
      'the listed key is not a pubkey',
      () => json({ names: { satoshi: 'nope' } })
    ],
    ['the listed key is not text', () => json({ names: { satoshi: 42 } })]
  ])(
    'resolves nothing and queries no relay when %s',
    async (_label, answer) => {
      stubFetch(async () => answer())

      expect(await resolveNip05Profile(ADDRESS)).toBeNull()
      expect(querySync).not.toHaveBeenCalled()
    }
  )

  it('resolves nothing when the host cannot be reached', async () => {
    stubFetch(async () => {
      throw new TypeError('Failed to fetch')
    })

    expect(await resolveNip05Profile(ADDRESS)).toBeNull()
  })

  it('queries only the websocket relays the record lists, eight at most', async () => {
    const listed = [
      'https://not-a-relay.example',
      ...Array.from({ length: 10 }, (_, i) => `wss://relay${i}.example`)
    ]
    stubIdentity({ satoshi: PUBKEY }, [kind0({ name: 'satoshi' })], {
      [PUBKEY]: listed
    })

    await resolveNip05Profile(ADDRESS)

    const relays = querySync.mock.calls[0]?.[0] as string[]
    expect(relays).toEqual(listed.slice(1, 9))
    expect(querySync.mock.calls[0]?.[1]).toEqual({
      kinds: [0],
      authors: [PUBKEY]
    })
  })

  it('falls back to the default relays when the record lists none usable', async () => {
    stubIdentity({ satoshi: PUBKEY }, [kind0({ name: 'satoshi' })], {
      [PUBKEY]: ['http://nope.example']
    })

    await resolveNip05Profile(ADDRESS)

    expect(querySync.mock.calls[0]?.[0]).toEqual(DEFAULT_NOSTR_RELAYS)
  })

  it('resolves nothing when no relay has a profile', async () => {
    stubIdentity({ satoshi: PUBKEY }, [])

    expect(await resolveNip05Profile(ADDRESS)).toBeNull()
  })

  it('resolves nothing, and still closes the relay sockets, when the relay query fails', async () => {
    stubIdentity({ satoshi: PUBKEY })
    querySync.mockRejectedValue(new Error('relay down'))

    expect(await resolveNip05Profile(ADDRESS)).toBeNull()
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('contactsActions.hydrateNip05Profile', () => {
  it('refuses text that is not a Lightning address', async () => {
    const fetchMock = stubIdentity({ satoshi: PUBKEY })

    expect(
      await contactsActions.hydrateNip05Profile('not an address')
    ).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reuses a profile fetched less than a week ago without any request', async () => {
    const fetchMock = stubIdentity({ satoshi: PUBKEY })
    const saved = contactsActions.upsertRecent({
      lightningAddress: ADDRESS,
      displayName: 'Satoshi',
      pubkey: PUBKEY,
      profileFetchedAt: Date.now() - WEEK + 60_000
    })

    expect(
      await contactsActions.hydrateNip05Profile(` ${ADDRESS.toUpperCase()} `)
    ).toEqual(saved)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refreshes a profile older than a week without moving the contact up the recents list', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    contactsActions.upsertRecent({
      lightningAddress: ADDRESS,
      displayName: 'Old name',
      pubkey: PUBKEY,
      profileFetchedAt: Date.now() - WEEK - 1
    })
    vi.setSystemTime(1_800_000_001_000)
    contactsActions.upsertRecent({ lightningAddress: 'alice@example.com' })
    stubIdentity({ satoshi: PUBKEY }, [
      kind0({ display_name: 'New name', picture: 'https://cdn.example/a.png' })
    ])
    vi.setSystemTime(1_800_000_002_000)

    const refreshed = await contactsActions.hydrateNip05Profile(ADDRESS)

    expect(refreshed).toMatchObject({
      name: 'New name',
      displayName: 'New name',
      avatarUrl: 'https://cdn.example/a.png',
      createdAt: 1_800_000_000_000,
      profileFetchedAt: 1_800_000_002_000
    })
    expect(
      renderHook(() => useContacts()).result.current.map(
        c => c.lightningAddress
      )
    ).toEqual(['alice@example.com', ADDRESS])
  })

  it('keeps the saved contact as it is when the profile cannot be resolved', async () => {
    stubIdentity(null)
    const saved = contactsActions.upsertRecent({
      lightningAddress: ADDRESS,
      name: 'Satoshi'
    })

    expect(await contactsActions.hydrateNip05Profile(ADDRESS)).toEqual(saved)
  })

  it('saves nothing for an unknown address that has no profile', async () => {
    stubIdentity(null)

    expect(await contactsActions.hydrateNip05Profile(ADDRESS)).toBeNull()
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('names a new contact after its profile', async () => {
    stubIdentity({ satoshi: PUBKEY }, [kind0({ name: 'Satoshi N.' })])

    expect(await contactsActions.hydrateNip05Profile(ADDRESS)).toMatchObject({
      name: 'Satoshi N.',
      displayName: 'Satoshi N.'
    })
  })

  it('names a new contact after its handle when the profile has no name', async () => {
    stubIdentity({ satoshi: PUBKEY }, [
      kind0({ picture: 'https://cdn.example/a.png' })
    ])

    expect(await contactsActions.hydrateNip05Profile(ADDRESS)).toMatchObject({
      name: 'satoshi',
      displayName: null,
      pubkey: PUBKEY,
      avatarUrl: 'https://cdn.example/a.png'
    })
  })
})

describe('contacts persistence', () => {
  const addresses = () =>
    renderHook(() => useContacts()).result.current.map(c => c.lightningAddress)

  it.each([
    ['broken JSON', '[{"id":'],
    ['an object instead of a list', '{"id":"1"}'],
    ['a list with a null entry', '[null]'],
    ['an entry without an address', '[{"id":"1","name":"x"}]']
  ])('reads %s as no contacts instead of crashing', (_label, raw) => {
    window.localStorage.setItem(KEY, raw)

    expect(addresses()).toEqual([])
  })

  it('drops duplicates already present in stored data', () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify([
        { id: '1', name: 'A', lightningAddress: 'a@example.com', createdAt: 2 },
        {
          id: '2',
          name: 'A again',
          lightningAddress: 'A@Example.com',
          createdAt: 1
        }
      ])
    )

    expect(addresses()).toEqual(['a@example.com'])
  })

  it('refuses to save something that is not a Lightning address', () => {
    expect(
      contactsActions.upsertRecent({ lightningAddress: 'lnbc1invoice' })
    ).toBeNull()
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('keeps only the 12 most recent recipients', () => {
    for (let i = 0; i < 14; i++) {
      contactsActions.upsertRecent({ lightningAddress: `user${i}@example.com` })
    }

    const list = addresses()

    expect(list).toHaveLength(12)
    expect(list[0]).toBe('user13@example.com')
    expect(list).not.toContain('user0@example.com')
  })

  it('keeps serving contacts from memory when storage is full', () => {
    blockStorage('localStorage', ['setItem'])
    const { result } = renderHook(() => useContacts())

    act(() => {
      contactsActions.upsertRecent({ lightningAddress: ADDRESS })
    })

    expect(result.current.map(c => c.lightningAddress)).toEqual([ADDRESS])
  })

  it('shows contacts saved from another tab and ignores unrelated keys', () => {
    const { result } = renderHook(() => useContacts())
    window.localStorage.setItem(
      KEY,
      JSON.stringify([
        { id: '1', name: 'A', lightningAddress: ADDRESS, createdAt: 1 }
      ])
    )

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }))
    })
    expect(result.current).toEqual([])

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })
    expect(result.current.map(c => c.lightningAddress)).toEqual([ADDRESS])
  })

  it('empties a mounted list on logout even when storage cannot be written', () => {
    const { result } = renderHook(() => useContacts())
    act(() => {
      contactsActions.upsertRecent({ lightningAddress: ADDRESS })
    })
    blockStorage('localStorage', ['removeItem'])

    act(() => clearContactsCache())

    expect(result.current).toEqual([])
  })
})
