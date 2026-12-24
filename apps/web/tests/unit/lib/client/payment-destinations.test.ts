import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  __resetPaymentDestinationsForTests,
  rememberPaymentDestination,
  splitPaymentDescription,
  useAddressAvatar,
  usePaymentDestination
} from '@/lib/client/payment-destinations'
import {
  __resetContactsCacheForTests,
  contactsActions
} from '@/lib/client/contacts-store'
import { getDomainAvatarUrl } from '@/lib/client/lightning-address-suggestions'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-payment-destinations'
const HASH = 'ab'.repeat(32)

const destination = (address = 'satoshi@example.com') => ({
  address,
  name: 'Satoshi',
  avatarUrl: 'https://cdn.example/satoshi.png',
  comment: 'gracias'
})

const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? '{}')

beforeEach(() => {
  window.localStorage.clear()
  __resetPaymentDestinationsForTests()
  __resetContactsCacheForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('rememberPaymentDestination', () => {
  it('saves the destination under the payment hash and shows it to a mounted reader', () => {
    const { result } = renderHook(() => usePaymentDestination(HASH))
    expect(result.current).toBeNull()

    act(() => rememberPaymentDestination(` ${HASH} `, destination()))

    expect(result.current).toMatchObject(destination())
    expect(stored()[HASH]).toMatchObject(destination())
  })

  it.each([null, '', '   '])('saves nothing for payment hash %j', hash => {
    rememberPaymentDestination(hash, destination())
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('drops an inline data: avatar so hundreds of payments cannot fill the storage quota', () => {
    rememberPaymentDestination(HASH, {
      ...destination(),
      avatarUrl: 'data:image/png;base64,AAAA'
    })

    expect(stored()[HASH].avatarUrl).toBeNull()
  })

  it('keeps only the 500 most recent payments', () => {
    vi.useFakeTimers()
    for (let i = 0; i <= 500; i++) {
      vi.setSystemTime(1_700_000_000_000 + i)
      rememberPaymentDestination(`hash-${i}`, destination())
    }

    const saved = stored()

    expect(Object.keys(saved)).toHaveLength(500)
    expect(saved['hash-0']).toBeUndefined()
    expect(saved['hash-500']).toBeDefined()
  })

  it('still serves this session from memory when storage is full', () => {
    blockStorage('localStorage', ['setItem'])
    const { result } = renderHook(() => usePaymentDestination(HASH))

    act(() => rememberPaymentDestination(HASH, destination()))

    expect(result.current).toMatchObject(destination())
  })
})

describe('usePaymentDestination', () => {
  it('returns nothing for an unknown or missing payment hash', () => {
    rememberPaymentDestination(HASH, destination())

    expect(
      renderHook(() => usePaymentDestination('cd'.repeat(32))).result.current
    ).toBeNull()
    expect(
      renderHook(() => usePaymentDestination(null)).result.current
    ).toBeNull()
  })

  it('treats corrupted stored data as empty instead of crashing', () => {
    window.localStorage.setItem(KEY, '{not json')

    expect(
      renderHook(() => usePaymentDestination(HASH)).result.current
    ).toBeNull()
  })

  // BUG: `JSON.parse('null')` is null, which read() caches and returns, so
  // the lookup throws inside render and takes the activity row down with it.
  // Correct: any stored value that is not an object reads as empty.
  it.fails('treats a stored null as empty instead of crashing', () => {
    window.localStorage.setItem(KEY, 'null')

    expect(
      renderHook(() => usePaymentDestination(HASH)).result.current
    ).toBeNull()
  })

  it('picks up a destination saved in another tab', () => {
    const { result } = renderHook(() => usePaymentDestination(HASH))
    expect(result.current).toBeNull()

    window.localStorage.setItem(
      KEY,
      JSON.stringify({ [HASH]: { ...destination(), savedAt: 1 } })
    )
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })

    expect(result.current).toMatchObject(destination())
  })

  it('ignores storage changes of other keys', () => {
    rememberPaymentDestination(HASH, destination())
    const { result } = renderHook(() => usePaymentDestination(HASH))

    window.localStorage.removeItem(KEY)
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'other' }))
    })

    expect(result.current).toMatchObject(destination())
  })
})

describe('useAddressAvatar', () => {
  const avatar = (address: string | null, saved?: string | null) =>
    renderHook(() => useAddressAvatar(address, saved)).result.current

  it('has no avatar without an address', () => {
    expect(avatar(null, 'https://cdn.example/x.png')).toBeNull()
  })

  it('prefers the avatar saved when the payment was sent', () => {
    contactsActions.upsertRecent({
      lightningAddress: 'satoshi@example.com',
      avatarUrl: 'https://cdn.example/contact.png'
    })

    expect(avatar('satoshi@example.com', 'https://cdn.example/saved.png')).toBe(
      'https://cdn.example/saved.png'
    )
  })

  it('falls back to the saved contact, matched case-insensitively', () => {
    contactsActions.upsertRecent({
      lightningAddress: 'satoshi@example.com',
      avatarUrl: 'https://cdn.example/contact.png'
    })

    expect(avatar('Satoshi@Example.com')).toBe(
      'https://cdn.example/contact.png'
    )
  })

  it('falls back to the domain logo for an unknown address', () => {
    expect(avatar('nobody@example.com')).toBe(getDomainAvatarUrl('example.com'))
    expect(avatar('not-an-address')).toBe(getDomainAvatarUrl(''))
  })
})

describe('splitPaymentDescription', () => {
  it('separates the payer comment from our LUD-16 label', () => {
    expect(
      splitPaymentDescription(' Payment to @satoshi: thanks\nfor lunch ')
    ).toEqual({ label: 'Payment to @satoshi', comment: 'thanks\nfor lunch' })
  })

  it.each([
    'Payment to @satoshi',
    'Coffee: large',
    'Payment to @sato shi: hi',
    ''
  ])('returns %j whole, with no comment', description => {
    expect(splitPaymentDescription(description)).toEqual({
      label: description,
      comment: null
    })
  })
})
