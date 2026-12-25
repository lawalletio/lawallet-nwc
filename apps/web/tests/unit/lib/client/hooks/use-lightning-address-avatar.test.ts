import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The lookup is NIP-05 plus a relay query: the resolver is the boundary, the
// localStorage cache stays real.
vi.mock('@/lib/client/contacts-store', () => ({
  resolveNip05Profile: vi.fn()
}))

import { readAvatar, writeAvatar } from '@/lib/client/cache/avatar-cache'
import {
  resolveNip05Profile,
  type ResolvedNip05Profile
} from '@/lib/client/contacts-store'
import { useLightningAddressAvatar } from '@/lib/client/hooks/use-lightning-address-avatar'

const resolve = vi.mocked(resolveNip05Profile)
const EMPTY = { avatarUrl: null, name: null, loading: false }
const profile = (
  over: Partial<ResolvedNip05Profile> = {}
): ResolvedNip05Profile => ({
  displayName: 'Alice A.',
  name: 'alice',
  pubkey: 'ab'.repeat(32),
  npub: 'npub1alice',
  avatarUrl: 'https://img.test/alice.png',
  ...over
})

beforeEach(() => {
  localStorage.clear()
  resolve.mockReset()
})

describe('useLightningAddressAvatar', () => {
  it.each([[null], [''], ['   '], ['alice'], ['alice@']])(
    'resolves nothing for %j, which is not a complete lightning address',
    address => {
      const { result } = renderHook(() => useLightningAddressAvatar(address))

      expect(result.current).toEqual(EMPTY)
      expect(resolve).not.toHaveBeenCalled()
    }
  )

  it('shows loading, then the avatar and display name of the profile behind the address', async () => {
    resolve.mockResolvedValue(profile())

    const { result } = renderHook(() =>
      useLightningAddressAvatar('alice@wallet.test')
    )

    expect(result.current).toEqual({
      avatarUrl: null,
      name: null,
      loading: true
    })
    await waitFor(() =>
      expect(result.current).toEqual({
        avatarUrl: 'https://img.test/alice.png',
        name: 'Alice A.',
        loading: false
      })
    )
    expect(resolve).toHaveBeenCalledExactlyOnceWith('alice@wallet.test')
  })

  it('falls back to the profile name when there is no display name', async () => {
    resolve.mockResolvedValue(profile({ displayName: null }))

    const { result } = renderHook(() =>
      useLightningAddressAvatar('alice@wallet.test')
    )

    await waitFor(() => expect(result.current.name).toBe('alice'))
  })

  it('looks the address up trimmed and lower-cased', async () => {
    resolve.mockResolvedValue(profile())

    const { result } = renderHook(() =>
      useLightningAddressAvatar('  Alice@Wallet.Test ')
    )

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(resolve).toHaveBeenCalledExactlyOnceWith('alice@wallet.test')
  })

  it('paints a cached profile on the first render without looking it up again', () => {
    writeAvatar('alice@wallet.test', {
      avatarUrl: 'https://img.test/cached.png',
      name: 'Cached Alice'
    })

    const { result } = renderHook(() =>
      useLightningAddressAvatar('alice@wallet.test')
    )

    expect(result.current).toEqual({
      avatarUrl: 'https://img.test/cached.png',
      name: 'Cached Alice',
      loading: false
    })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('remembers the pubkey behind a resolved address so a remount needs no second lookup', async () => {
    resolve.mockResolvedValue(profile())
    const first = renderHook(() =>
      useLightningAddressAvatar('alice@wallet.test')
    )
    await waitFor(() => expect(first.result.current.loading).toBe(false))
    first.unmount()

    const second = renderHook(() =>
      useLightningAddressAvatar('alice@wallet.test')
    )

    expect(second.result.current.avatarUrl).toBe('https://img.test/alice.png')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(readAvatar('alice@wallet.test')).toMatchObject({
      pubkey: 'ab'.repeat(32)
    })
  })

  it.each([
    ['resolves to no profile', () => Promise.resolve(null)],
    ['fails', () => Promise.reject(new Error('relay down'))]
  ])(
    'settles with no avatar when the lookup %s, and does not ask again on remount',
    async (_name, answer) => {
      resolve.mockImplementation(answer)
      const first = renderHook(() =>
        useLightningAddressAvatar('ghost@wallet.test')
      )
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(first.result.current).toEqual(EMPTY))
      first.unmount()

      const second = renderHook(() =>
        useLightningAddressAvatar('ghost@wallet.test')
      )

      expect(second.result.current).toEqual(EMPTY)
      expect(resolve).toHaveBeenCalledTimes(1)
    }
  )

  it('shares one lookup between two inputs showing the same address', async () => {
    let answer: (p: ResolvedNip05Profile) => void = () => {}
    resolve.mockReturnValue(new Promise(r => (answer = r)))

    const { result } = renderHook(() => ({
      a: useLightningAddressAvatar('alice@wallet.test'),
      b: useLightningAddressAvatar('alice@wallet.test')
    }))
    await act(async () => answer(profile()))

    expect(resolve).toHaveBeenCalledTimes(1)
    expect(result.current.a.avatarUrl).toBe('https://img.test/alice.png')
    expect(result.current.b.avatarUrl).toBe('https://img.test/alice.png')
  })

  it("never shows the previous address's late profile after the address changes", async () => {
    let answerAlice: (p: ResolvedNip05Profile) => void = () => {}
    resolve.mockImplementation(address =>
      address === 'alice@wallet.test'
        ? new Promise(r => (answerAlice = r))
        : Promise.resolve(
            profile({
              displayName: 'Bob',
              avatarUrl: 'https://img.test/bob.png'
            })
          )
    )
    const { result, rerender } = renderHook(
      ({ address }: { address: string }) => useLightningAddressAvatar(address),
      { initialProps: { address: 'alice@wallet.test' } }
    )

    rerender({ address: 'bob@wallet.test' })
    await waitFor(() => expect(result.current.name).toBe('Bob'))
    await act(async () => answerAlice(profile()))

    expect(result.current).toEqual({
      avatarUrl: 'https://img.test/bob.png',
      name: 'Bob',
      loading: false
    })
  })

  it('clears the avatar when the address stops being complete', async () => {
    resolve.mockResolvedValue(profile())
    const { result, rerender } = renderHook(
      ({ address }: { address: string }) => useLightningAddressAvatar(address),
      { initialProps: { address: 'alice@wallet.test' } }
    )
    await waitFor(() => expect(result.current.avatarUrl).not.toBeNull())

    rerender({ address: 'alice@' })

    expect(result.current).toEqual(EMPTY)
  })
})
