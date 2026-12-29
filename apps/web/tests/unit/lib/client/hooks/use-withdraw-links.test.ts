import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { ApiClientError } from '@/lib/client/api-client'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  useWithdrawLink,
  useWithdrawLinkMutations,
  useWithdrawLinksPage
} from '@/lib/client/hooks/use-withdraw-links'

const LINK = { id: 'wl_1', title: 'Gift', amountSats: 2100, status: 'ACTIVE' }
const FIRST_PAGE = { limit: 20, cursor: null }
const page = (...items: unknown[]) => ({ items, nextCursor: null })

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useWithdrawLinksPage', () => {
  it('exposes the links of the signed-in user after loading them with the session token', async () => {
    const seen = respond('get', '/api/withdraw-links', page(LINK))

    const { result } = renderHook(() => useWithdrawLinksPage(FIRST_PAGE))

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual(page(LINK)))
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(seen).toEqual([
      {
        method: 'GET',
        path: '/api/withdraw-links?limit=20',
        body: null,
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Insufficient permissions'],
    [500, 'Request failed (500)']
  ])(
    'exposes an error and no links when the server answers %i',
    async (status, message) => {
      respondError('get', '/api/withdraw-links', status)

      const { result } = renderHook(() => useWithdrawLinksPage(FIRST_PAGE))

      await waitFor(() => expect(result.current.error).not.toBeNull())
      expect(result.current.error).toBeInstanceOf(ApiClientError)
      expect(result.current.error).toMatchObject({ status, message })
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no links when the request never reaches the server', async () => {
    respondNetworkFailure('get', '/api/withdraw-links')

    const { result } = renderHook(() => useWithdrawLinksPage(FIRST_PAGE))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })
})

describe('useWithdrawLink', () => {
  it('loads one link by id', async () => {
    const detail = { ...LINK, shareUrl: 'https://wallet.test/w/tok' }
    const seen = respond('get', '/api/withdraw-links/wl_1', detail)

    const { result } = renderHook(() => useWithdrawLink('wl_1'))

    await waitFor(() => expect(result.current.data).toEqual(detail))
    expect(seen.map(r => r.path)).toEqual(['/api/withdraw-links/wl_1'])
  })

  it('makes no request and stays idle without an id', async () => {
    const seen = respond('get', '/api/withdraw-links/:id', {})

    const { result } = renderHook(() => useWithdrawLink(null))

    expect(result.current).toMatchObject({
      data: null,
      loading: false,
      error: null
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen).toEqual([])
  })
})

describe('useWithdrawLinkMutations', () => {
  it('creates a link with the given input and the mounted list refetches to include it', async () => {
    const created = { ...LINK, id: 'wl_2', shareUrl: 'https://wallet.test/w/2' }
    const list = respond('get', '/api/withdraw-links', seen =>
      seen.length === 1 ? page(LINK) : page(LINK, created)
    )
    const posts = respond('post', '/api/withdraw-links', created, 201)
    const { result } = renderHook(() => ({
      list: useWithdrawLinksPage(FIRST_PAGE),
      mutations: useWithdrawLinkMutations()
    }))
    await waitFor(() => expect(result.current.list.data).toEqual(page(LINK)))

    const input = { title: 'Gift', amountSats: 2100, uses: 1 }
    let returned: unknown
    await act(async () => {
      returned = await result.current.mutations.create(input as never)
    })

    expect(returned).toEqual(created)
    expect(posts).toEqual([
      {
        method: 'POST',
        path: '/api/withdraw-links',
        body: input,
        authorization: `Bearer ${JWT}`
      }
    ])
    await waitFor(() =>
      expect(result.current.list.data).toEqual(page(LINK, created))
    )
    expect(list).toHaveLength(2)
    expect(result.current.mutations.loading).toBe(false)
  })

  it('reclaims a link through its reclaim endpoint without a body', async () => {
    respond('get', '/api/withdraw-links', [])
    const reclaimed = { ...LINK, status: 'RECLAIMED' }
    const posts = respond('post', '/api/withdraw-links/wl_1/reclaim', reclaimed)
    const { result } = renderHook(() => useWithdrawLinkMutations())

    let returned: unknown
    await act(async () => {
      returned = await result.current.reclaim('wl_1')
    })

    expect(returned).toEqual(reclaimed)
    expect(posts).toMatchObject([
      { method: 'POST', path: '/api/withdraw-links/wl_1/reclaim', body: null }
    ])
  })

  it("rejects with the server's message and leaves the list untouched when a reclaim is refused", async () => {
    const list = respond('get', '/api/withdraw-links', page(LINK))
    respondError(
      'post',
      '/api/withdraw-links/wl_1/reclaim',
      409,
      'Link already claimed',
      'CONFLICT'
    )
    const { result } = renderHook(() => ({
      list: useWithdrawLinksPage(FIRST_PAGE),
      mutations: useWithdrawLinkMutations()
    }))
    await waitFor(() => expect(result.current.list.data).toEqual(page(LINK)))

    let failure: unknown
    await act(async () => {
      failure = await result.current.mutations.reclaim('wl_1').catch(e => e)
    })

    expect(failure).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'Link already claimed'
    })
    expect(result.current.list.data).toEqual(page(LINK))
    expect(list).toHaveLength(1)
    expect(result.current.mutations.loading).toBe(false)
  })
})
