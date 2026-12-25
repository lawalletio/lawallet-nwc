import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const auth = vi.hoisted(() => ({
  get: vi.fn(),
  state: {
    status: 'authenticated' as 'loading' | 'unauthenticated' | 'authenticated',
    pubkey: 'pk-alice' as string | null,
    role: 'USER' as string | null,
    apiClient: {} as { get: (path: string) => Promise<unknown> }
  }
}))
auth.state.apiClient.get = auth.get

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => auth.state
}))

import {
  readClaimStatus,
  usePrimaryAddress,
  useVerifiedNip05,
  writeClaimStatus
} from '@/lib/client/nip05-claim-status'

const ADDRESS = 'alice@wallet.test'

/** Storage that refuses everything, as in a browser that blocks site data. */
function breakStorage() {
  const refuse = () => {
    throw new DOMException('denied', 'SecurityError')
  }
  vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse })
}

beforeEach(() => {
  localStorage.clear()
  clearApiCache()
  auth.get.mockReset()
  auth.get.mockResolvedValue({ lightningAddress: ADDRESS })
  auth.state.status = 'authenticated'
  auth.state.pubkey = 'pk-alice'
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('claim status storage', () => {
  it('reads back what was written for that key and address', () => {
    expect(readClaimStatus('pk-alice', ADDRESS)).toBeNull()

    writeClaimStatus('pk-alice', ADDRESS, 'dismissed')
    expect(readClaimStatus('pk-alice', ADDRESS)).toBe('dismissed')

    writeClaimStatus('pk-alice', ADDRESS, 'claimed')
    expect(readClaimStatus('pk-alice', ADDRESS)).toBe('claimed')
  })

  it('treats the address case-insensitively', () => {
    writeClaimStatus('pk-alice', 'Alice@Wallet.TEST', 'claimed')

    expect(readClaimStatus('pk-alice', ADDRESS)).toBe('claimed')
  })

  it('keeps the status of one key or address from leaking to another', () => {
    writeClaimStatus('pk-alice', ADDRESS, 'claimed')

    expect(readClaimStatus('pk-bob', ADDRESS)).toBeNull()
    expect(readClaimStatus('pk-alice', 'other@wallet.test')).toBeNull()
  })

  it('reads as unknown when storage is unavailable', () => {
    writeClaimStatus('pk-alice', ADDRESS, 'claimed')
    breakStorage()

    expect(readClaimStatus('pk-alice', ADDRESS)).toBeNull()
  })

  it('still notifies listeners when storage refuses the write', () => {
    breakStorage()
    const onChange = vi.fn()
    window.addEventListener('lawallet-nip05-claim', onChange)

    expect(() => writeClaimStatus('pk-alice', ADDRESS, 'claimed')).not.toThrow()

    expect(onChange).toHaveBeenCalledOnce()
    window.removeEventListener('lawallet-nip05-claim', onChange)
  })
})

describe('usePrimaryAddress', () => {
  it('returns the primary address of the signed-in user', async () => {
    const { result } = renderHook(() => usePrimaryAddress())

    await waitFor(() => expect(result.current).toBe(ADDRESS))
    expect(auth.get).toHaveBeenCalledWith('/api/users/me')
  })

  it('is null for a user without an address', async () => {
    auth.get.mockResolvedValue({ lightningAddress: null })

    const { result } = renderHook(() => usePrimaryAddress())

    await waitFor(() => expect(auth.get).toHaveBeenCalled())
    await act(async () => {})
    expect(result.current).toBeNull()
  })

  it.each(['unauthenticated', 'loading'] as const)(
    'never asks the API while the session is %s',
    async status => {
      auth.state.status = status
      auth.state.pubkey = null

      const { result } = renderHook(() => usePrimaryAddress())
      await act(async () => {})

      expect(result.current).toBeNull()
      expect(auth.get).not.toHaveBeenCalled()
    }
  )
})

describe('useVerifiedNip05', () => {
  it('shows the address as verified only once its claim is recorded on this device', async () => {
    const { result } = renderHook(() => useVerifiedNip05())
    await waitFor(() => expect(auth.get).toHaveBeenCalled())
    await act(async () => {})
    expect(result.current).toBeNull()

    act(() => writeClaimStatus('pk-alice', ADDRESS, 'claimed'))

    expect(result.current).toBe(ADDRESS)
  })

  it('is verified on first render when the claim was recorded earlier', async () => {
    writeClaimStatus('pk-alice', ADDRESS, 'claimed')

    const { result } = renderHook(() => useVerifiedNip05())

    await waitFor(() => expect(result.current).toBe(ADDRESS))
  })

  it('does not treat a dismissed prompt as verified', async () => {
    writeClaimStatus('pk-alice', ADDRESS, 'dismissed')

    const { result } = renderHook(() => useVerifiedNip05())
    await waitFor(() => expect(auth.get).toHaveBeenCalled())
    await act(async () => {})

    expect(result.current).toBeNull()
  })

  it('does not show another key’s claim for the same address', async () => {
    writeClaimStatus('pk-bob', ADDRESS, 'claimed')

    const { result } = renderHook(() => useVerifiedNip05())
    await waitFor(() => expect(auth.get).toHaveBeenCalled())
    await act(async () => {})

    expect(result.current).toBeNull()
  })

  it('follows a claim made in another tab', async () => {
    const { result } = renderHook(() => useVerifiedNip05())
    await waitFor(() => expect(auth.get).toHaveBeenCalled())
    await act(async () => {})

    localStorage.setItem(`lawallet-nip05-claim:pk-alice:${ADDRESS}`, 'claimed')
    act(() => {
      window.dispatchEvent(new Event('storage'))
    })

    expect(result.current).toBe(ADDRESS)
  })

  it('stops listening once unmounted', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const { unmount } = renderHook(() => useVerifiedNip05())
    await act(async () => {})

    unmount()

    for (const type of ['lawallet-nip05-claim', 'storage']) {
      const listeners = (spy: typeof add | typeof remove) =>
        spy.mock.calls.filter(c => c[0] === type).map(c => c[1])
      expect(listeners(add)).not.toEqual([])
      expect(listeners(remove)).toEqual(listeners(add))
    }
  })
})
