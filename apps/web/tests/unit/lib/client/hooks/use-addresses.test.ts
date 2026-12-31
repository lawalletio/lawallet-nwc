import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { clearApiCache } from '@/lib/client/hooks/use-api'
import { useAddressesPage } from '@/lib/client/hooks/use-addresses'

const LIST = '/api/lightning-addresses'
const PAGE = { items: [{ username: 'alice' }], nextCursor: 'c2' }

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useAddressesPage', () => {
  it('asks for the first page with only a limit when nothing is searched', async () => {
    const seen = respond('get', LIST, PAGE)

    const { result } = renderHook(() =>
      useAddressesPage({ limit: 25, cursor: null, q: '   ' })
    )

    await waitFor(() => expect(result.current.data).toEqual(PAGE))
    expect(seen).toEqual([
      {
        method: 'GET',
        path: `${LIST}?limit=25`,
        body: null,
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it('sends the cursor and the search without its outer spaces', async () => {
    const seen = respond('get', LIST, PAGE)

    const { result } = renderHook(() =>
      useAddressesPage({ limit: 25, cursor: 'c1', q: ' alice ' })
    )

    await waitFor(() => expect(result.current.data).toEqual(PAGE))
    expect(seen.map(r => r.path)).toEqual([
      `${LIST}?limit=25&cursor=c1&q=alice`
    ])
  })

  it('makes no request when disabled for a non-admin', async () => {
    const seen = respond('get', LIST, PAGE)

    const { result } = renderHook(() =>
      useAddressesPage({ limit: 25, cursor: null, q: '' }, false)
    )
    await settle()

    expect(result.current).toMatchObject({ data: null, loading: false })
    expect(seen).toEqual([])
  })

  it('exposes an error and no page when the server refuses', async () => {
    respondError('get', LIST, 403)

    const { result } = renderHook(() =>
      useAddressesPage({ limit: 25, cursor: null, q: '' })
    )

    await waitFor(() =>
      expect(result.current.error).toMatchObject({ status: 403 })
    )
    expect(result.current.data).toBeNull()
  })
})
