import { act, renderHook, waitFor } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  auth,
  JWT,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { ApiClientError } from '@/lib/client/api-client'
import {
  clearApiCache,
  invalidateApiPath,
  useApi,
  useMutation,
  usePageApi,
  withQuery
} from '@/lib/client/hooks/use-api'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'

const STORAGE_KEY = 'lawallet-api-cache'

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useApi error mapping', () => {
  it("surfaces the server's message, code and status from the error envelope", async () => {
    respondError('get', '/api/cards', 403, 'Cards are admin only', 'FORBIDDEN')

    const { result } = renderHook(() => useApi('/api/cards'))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).toBeInstanceOf(ApiClientError)
    expect(result.current.error).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      message: 'Cards are admin only'
    })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Insufficient permissions'],
    [500, 'Request failed (500)']
  ])(
    'falls back to a status-specific message when a %i carries no error body',
    async (status, message) => {
      respondError('get', '/api/cards', status)

      const { result } = renderHook(() => useApi('/api/cards'))

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
    }
  )

  it('reports a network failure as an error when there is nothing to show', async () => {
    respondNetworkFailure('get', '/api/cards')

    const { result } = renderHook(() => useApi('/api/cards'))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('surfaces an HTTP error from a refetch even when data is already on screen', async () => {
    respond('get', '/api/cards', [{ id: 'c1' }])
    const { result } = renderHook(() => useApi('/api/cards'))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'c1' }]))

    respondError('get', '/api/cards', 500, 'Database unavailable')
    await act(() => result.current.refetch())

    expect(result.current.error).toMatchObject({
      status: 500,
      message: 'Database unavailable'
    })
    expect(result.current.loading).toBe(false)
  })

  it('clears a previous error once a refetch succeeds', async () => {
    respondError('get', '/api/cards', 500)
    const { result } = renderHook(() => useApi('/api/cards'))
    await waitFor(() => expect(result.current.error).not.toBeNull())

    respond('get', '/api/cards', [{ id: 'c1' }])
    await act(() => result.current.refetch())

    expect(result.current.error).toBeNull()
    expect(result.current.data).toEqual([{ id: 'c1' }])
  })
})

describe('useApi offline behaviour', () => {
  it('keeps the data on screen without an error when a refetch gets no HTTP answer', async () => {
    respond('get', '/api/wallet/addresses', [{ username: 'alice' }])
    const { result } = renderHook(() => useApi('/api/wallet/addresses'))
    await waitFor(() =>
      expect(result.current.data).toEqual([{ username: 'alice' }])
    )

    respondNetworkFailure('get', '/api/wallet/addresses')
    await act(() => result.current.refetch())

    expect(result.current.data).toEqual([{ username: 'alice' }])
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('refetches and swaps in the live data when the browser comes back online', async () => {
    const seen = respond('get', '/api/wallet/addresses', requests => [
      { username: requests.length === 1 ? 'cached' : 'live' }
    ])
    const { result } = renderHook(() => useApi('/api/wallet/addresses'))
    await waitFor(() =>
      expect(result.current.data).toEqual([{ username: 'cached' }])
    )

    act(() => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() =>
      expect(result.current.data).toEqual([{ username: 'live' }])
    )
    expect(seen).toHaveLength(2)
  })

  it('paints the persisted copy of the signed-in account and keeps it while offline', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        authKey: 'authenticated:user-pubkey:USER',
        entries: {
          '/api/wallet/addresses': {
            data: [{ username: 'persisted' }],
            fetchedAt: Date.now() - 60_000
          }
        }
      })
    )
    respondNetworkFailure('get', '/api/wallet/addresses')

    const { result } = renderHook(() => useApi('/api/wallet/addresses'))

    expect(result.current.data).toEqual([{ username: 'persisted' }])
    expect(result.current.loading).toBe(false)
    await settle()
    expect(result.current.data).toEqual([{ username: 'persisted' }])
    expect(result.current.error).toBeNull()
  })

  it('loads from the network when the persisted cache is corrupt', async () => {
    localStorage.setItem(STORAGE_KEY, '{not json')
    respond('get', '/api/wallet/addresses', [{ username: 'live' }])

    const { result } = renderHook(() => useApi('/api/wallet/addresses'))

    expect(result.current.data).toBeNull()
    await waitFor(() =>
      expect(result.current.data).toEqual([{ username: 'live' }])
    )
  })

  it('persists wallet reads for the next launch but never a wallet connection string', async () => {
    respond('get', '/api/remote-wallets', [{ id: 'w1' }])
    respond('get', '/api/remote-wallets/w1/connection-string', {
      connectionString: 'nostr+walletconnect://secret'
    })
    const { result } = renderHook(() => ({
      list: useApi('/api/remote-wallets'),
      secret: useApi('/api/remote-wallets/w1/connection-string')
    }))
    await waitFor(() => {
      expect(result.current.list.data).not.toBeNull()
      expect(result.current.secret.data).not.toBeNull()
    })

    await waitFor(
      () => expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull(),
      { timeout: 3000 }
    )
    const stored = localStorage.getItem(STORAGE_KEY)!
    expect(JSON.parse(stored).entries).toEqual({
      '/api/remote-wallets': {
        data: [{ id: 'w1' }],
        fetchedAt: expect.any(Number)
      }
    })
    expect(stored).not.toContain('nostr+walletconnect')
  })
})

describe('useApi refetch triggers', () => {
  it('refetches when the SSE event of its resource arrives, even with a fresh cache', async () => {
    const seen = respond('get', '/api/withdraw-links', requests => [
      { id: `v${requests.length}` }
    ])
    const { result } = renderHook(() => useApi('/api/withdraw-links'))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'v1' }]))

    act(() => bumpSSEVersions(['withdraw-links:updated']))

    await waitFor(() => expect(result.current.data).toEqual([{ id: 'v2' }]))
    expect(seen).toHaveLength(2)
  })

  it('does not refetch on an SSE event of another resource', async () => {
    const seen = respond('get', '/api/withdraw-links', [{ id: 'v1' }])
    const { result } = renderHook(() => useApi('/api/withdraw-links'))
    await waitFor(() => expect(result.current.data).not.toBeNull())

    act(() => bumpSSEVersions(['cards:updated']))
    await settle()

    expect(seen).toHaveLength(1)
  })

  it.each([
    ['/api/card-designs/list', 'designs:updated'],
    ['/api/wallet/addresses/alice/invoices', 'invoices:updated'],
    ['/api/wallet/addresses/alice', 'addresses:updated'],
    [
      '/api/remote-wallets/w1/notifications',
      'remote-wallet-notifications:updated'
    ]
  ] as const)(
    '%s refetches on %s and not on cards:updated',
    async (path, event) => {
      const seen = respond('get', path, { ok: true })
      const { result } = renderHook(() => useApi(path))
      await waitFor(() => expect(result.current.data).not.toBeNull())

      act(() => bumpSSEVersions(['cards:updated']))
      await settle()
      expect(seen).toHaveLength(1)

      act(() => bumpSSEVersions([event]))
      await waitFor(() => expect(seen).toHaveLength(2))
    }
  )

  it('keeps showing the current data, without a loading flash, while an invalidated path refetches', async () => {
    const seen = respond('get', '/api/cards', requests => [
      { id: `v${requests.length}` }
    ])
    const { result } = renderHook(() => useApi('/api/cards'))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'v1' }]))

    act(() => invalidateApiPath('/api/cards'))

    expect(result.current.data).toEqual([{ id: 'v1' }])
    expect(result.current.loading).toBe(false)
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'v2' }]))
    expect(seen).toHaveLength(2)
  })

  it('discards an answer that was already in flight when its path was invalidated', async () => {
    let requests = 0
    server.use(
      http.get('*/api/cards', async () => {
        const n = ++requests
        // The first answer is slow: it predates the invalidation below.
        if (n === 1) await delay(80)
        return HttpResponse.json([{ id: `v${n}` }])
      })
    )
    const { result } = renderHook(() => useApi('/api/cards'))
    await waitFor(() => expect(requests).toBe(1))

    act(() => invalidateApiPath('/api/cards'))

    await waitFor(() => expect(result.current.data).toEqual([{ id: 'v2' }]))
    await settle(120)
    expect(result.current.data).toEqual([{ id: 'v2' }])
  })

  it('waits for auth to settle before requesting, then sends the session token', async () => {
    auth.status = 'loading'
    auth.jwt = null
    const seen = respond('get', '/api/cards', [])
    const { result, rerender } = renderHook(() => useApi('/api/cards'))
    await settle()
    expect(seen).toEqual([])

    auth.status = 'authenticated'
    auth.jwt = JWT
    rerender()

    await waitFor(() => expect(result.current.data).toEqual([]))
    expect(seen).toMatchObject([{ authorization: `Bearer ${JWT}` }])
  })

  it('drops the previous path data immediately when the path changes', async () => {
    respond('get', '/api/cards/a', { id: 'a' })
    respond('get', '/api/cards/b', { id: 'b' })
    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useApi(path),
      { initialProps: { path: '/api/cards/a' } }
    )
    await waitFor(() => expect(result.current.data).toEqual({ id: 'a' }))

    rerender({ path: '/api/cards/b' })

    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual({ id: 'b' }))
  })
})

describe('usePageApi', () => {
  type Page = { items: string[]; nextCursor: string | null }
  const PAGE_1 = '/api/users?limit=10'
  const PAGE_2 = '/api/users?limit=10&cursor=a'

  async function onPageOne() {
    respond('get', '/api/users', { items: ['alice'], nextCursor: 'a' })
    const hook = renderHook(({ path }) => usePageApi<Page>(path), {
      initialProps: { path: PAGE_1 }
    })
    await waitFor(() => expect(hook.result.current.data).not.toBeNull())
    return hook
  }

  it('keeps the rows of the last page that loaded when the next one fails', async () => {
    const { result, rerender } = await onPageOne()

    respondError('get', '/api/users', 500, 'Database unavailable')
    rerender({ path: PAGE_2 })

    await waitFor(() =>
      expect(result.current.error?.message).toBe('Database unavailable')
    )
    // No cursor: the one of the kept page leads to the page that failed.
    expect(result.current.data).toEqual({ items: ['alice'], nextCursor: null })

    respond('get', '/api/users', { items: ['bob'], nextCursor: 'b' })
    await act(() => result.current.refetch())
    expect(result.current.error).toBeNull()
    expect(result.current.data).toEqual({ items: ['bob'], nextCursor: 'b' })
  })

  it('keeps the cursor when only the refresh of the same page fails', async () => {
    const { result } = await onPageOne()

    respondError('get', '/api/users', 500, 'Database unavailable')
    await act(() => result.current.refetch())

    expect(result.current.error).not.toBeNull()
    expect(result.current.data).toEqual({ items: ['alice'], nextCursor: 'a' })
  })

  it('never shows one account the rows another one loaded', async () => {
    const { result, rerender } = await onPageOne()

    respondError('get', '/api/users', 403, 'Not allowed')
    auth.pubkey = 'someone-else'
    rerender({ path: PAGE_2 })

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.data).toBeNull()
  })
})

describe('useMutation', () => {
  it('sends the method, path and JSON body with the session token and returns the answer', async () => {
    const seen = respond('patch', '/api/cards/c1', { id: 'c1', title: 'New' })
    const { result } = renderHook(() =>
      useMutation<{ title: string }, { id: string; title: string }>()
    )

    let returned: unknown
    await act(async () => {
      returned = await result.current.mutate('patch', '/api/cards/c1', {
        title: 'New'
      })
    })

    expect(returned).toEqual({ id: 'c1', title: 'New' })
    expect(seen).toEqual([
      {
        method: 'PATCH',
        path: '/api/cards/c1',
        body: { title: 'New' },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(result.current).toMatchObject({ loading: false, error: null })
  })

  it("rejects with the server's error, exposes it, and clears it on the next success", async () => {
    respondError('post', '/api/cards', 409, 'Card already exists', 'CONFLICT')
    const { result } = renderHook(() => useMutation<object, object>())

    let failure: unknown
    await act(async () => {
      failure = await result.current
        .mutate('post', '/api/cards', {})
        .catch(e => e)
    })
    expect(failure).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'Card already exists'
    })
    expect(result.current.error).toBe(failure)
    expect(result.current.loading).toBe(false)

    respond('post', '/api/cards', { id: 'c2' })
    await act(async () => {
      await result.current.mutate('post', '/api/cards', {})
    })
    expect(result.current.error).toBeNull()
  })

  it('refetches the invalidated path and its filtered variants, but not a path that only shares the prefix', async () => {
    const plain = respond('get', '/api/cards', [])
    const designs = respond('get', '/api/card-designs', [])
    respond('post', '/api/cards', { id: 'c1' })
    const { result } = renderHook(() => ({
      all: useApi('/api/cards'),
      paired: useApi('/api/cards?paired=true'),
      designs: useApi('/api/card-designs'),
      mutation: useMutation<object, object>(['/api/cards'])
    }))
    await waitFor(() => {
      expect(plain).toHaveLength(2)
      expect(designs).toHaveLength(1)
    })

    await act(async () => {
      await result.current.mutation.mutate('post', '/api/cards', {})
    })

    await waitFor(() => expect(plain).toHaveLength(4))
    expect(plain.map(r => r.path).sort()).toEqual([
      '/api/cards',
      '/api/cards',
      '/api/cards?paired=true',
      '/api/cards?paired=true'
    ])
    await settle()
    expect(designs).toHaveLength(1)
  })

  it('does not refetch the invalidated paths when the mutation fails', async () => {
    const list = respond('get', '/api/cards', [])
    respondError('post', '/api/cards', 400, 'Invalid card')
    const { result } = renderHook(() => ({
      all: useApi('/api/cards'),
      mutation: useMutation<object, object>(['/api/cards'])
    }))
    await waitFor(() => expect(list).toHaveLength(1))

    await act(async () => {
      await result.current.mutation
        .mutate('post', '/api/cards', {})
        .catch(() => {})
    })
    await settle()

    expect(list).toHaveLength(1)
  })
})

describe('withQuery', () => {
  it('appends defined params and drops undefined or empty ones so the cache key stays stable', () => {
    expect(
      withQuery('/api/x', { status: 'PAID', limit: 20, cursor: undefined })
    ).toBe('/api/x?status=PAID&limit=20')
    expect(withQuery('/api/x', { status: '', cursor: undefined })).toBe(
      '/api/x'
    )
  })
})
