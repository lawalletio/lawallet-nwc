import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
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
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'
import { useDesignMutations, useDesigns } from '@/lib/client/hooks/use-designs'

const LIST = '/api/card-designs/list'
const API_DESIGN = {
  id: 'd1',
  description: 'Orange',
  imageUrl: 'https://img.test/orange.png',
  createdAt: '2026-01-01T00:00:00.000Z'
}
const DESIGN = {
  id: 'd1',
  description: 'Orange',
  image: 'https://img.test/orange.png',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useDesigns', () => {
  it('exposes the designs in the dashboard shape: image from imageUrl, updatedAt from createdAt', async () => {
    const seen = respond('get', LIST, [
      API_DESIGN,
      { ...API_DESIGN, id: 'd2', archivedAt: '2026-02-02T00:00:00.000Z' }
    ])

    const { result } = renderHook(() => useDesigns())

    expect(result.current).toMatchObject({ data: null, loading: true })
    await waitFor(() =>
      expect(result.current.data).toEqual([
        DESIGN,
        { ...DESIGN, id: 'd2', archivedAt: '2026-02-02T00:00:00.000Z' }
      ])
    )
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      { method: 'GET', path: LIST, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('makes no request when disabled for a caller without the permission', async () => {
    const seen = respond('get', LIST, [API_DESIGN])

    const { result } = renderHook(() => useDesigns({ enabled: false }))
    await settle()

    expect(result.current).toMatchObject({
      data: null,
      loading: false,
      error: null
    })
    expect(seen).toEqual([])
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Insufficient permissions'],
    [500, 'Request failed (500)']
  ])(
    'exposes an error and no designs when the server answers %i',
    async (status, message) => {
      respondError('get', LIST, status)

      const { result } = renderHook(() => useDesigns())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no designs when the network fails', async () => {
    respondNetworkFailure('get', LIST)

    const { result } = renderHook(() => useDesigns())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })

  it('refetches when the server announces that the designs changed', async () => {
    const seen = respond('get', LIST, requests =>
      requests.length === 1 ? [] : [API_DESIGN]
    )
    const { result } = renderHook(() => useDesigns())
    await waitFor(() => expect(result.current.data).toEqual([]))

    act(() => bumpSSEVersions(['designs:updated']))

    await waitFor(() => expect(result.current.data).toEqual([DESIGN]))
    expect(seen).toHaveLength(2)
  })
})

describe('useDesignMutations', () => {
  type Mutations = ReturnType<typeof useDesignMutations>

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'put' | 'delete',
      string,
      unknown,
      unknown,
      unknown
    ]
  >([
    [
      'importDesigns posts to the import endpoint',
      m => m.importDesigns(),
      'post',
      '/api/card-designs/import',
      null,
      { imported: 3 },
      { imported: 3 }
    ],
    [
      'importFromVeintiuno posts to the veintiuno import endpoint',
      m => m.importFromVeintiuno(),
      'post',
      '/api/card-designs/import-veintiuno',
      null,
      { success: true, imported: 5, updated: 1, total: 6 },
      { success: true, imported: 5, updated: 1, total: 6 }
    ],
    [
      'removeFromVeintiuno deletes on the veintiuno import endpoint',
      m => m.removeFromVeintiuno(),
      'delete',
      '/api/card-designs/import-veintiuno',
      null,
      { success: true, removed: 5, skipped: 1 },
      { success: true, removed: 5, skipped: 1 }
    ],
    [
      'createDesign posts the description and image URL and returns the design in the dashboard shape',
      m =>
        m.createDesign({
          description: 'Orange',
          imageUrl: 'https://img.test/orange.png'
        }),
      'post',
      '/api/card-designs',
      { description: 'Orange', imageUrl: 'https://img.test/orange.png' },
      API_DESIGN,
      DESIGN
    ],
    [
      'updateDesign puts the changes under the URL-encoded id and returns the design in the dashboard shape',
      m => m.updateDesign('veintiuno/1', { archived: true }),
      'put',
      '/api/card-designs/veintiuno%2F1',
      { archived: true },
      { ...API_DESIGN, archivedAt: '2026-03-03T00:00:00.000Z' },
      { ...DESIGN, archivedAt: '2026-03-03T00:00:00.000Z' }
    ]
  ])('%s', async (_name, call, method, path, body, answer, expected) => {
    const writes = respond(
      method,
      path.replace('veintiuno%2F1', ':id'),
      answer as never
    )
    const { result } = renderHook(() => useDesignMutations())

    let returned: unknown
    await act(async () => {
      returned = await call(result.current)
    })

    expect(returned).toEqual(expected)
    expect(writes).toEqual([
      {
        method: method.toUpperCase(),
        path,
        body,
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(result.current).toMatchObject({
      loading: false,
      importing: false,
      importingVeintiuno: false,
      removingVeintiuno: false,
      creating: false,
      updating: false,
      error: null
    })
  })

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'put' | 'delete',
      string
    ]
  >([
    [
      'importDesigns',
      m => m.importDesigns(),
      'post',
      '/api/card-designs/import'
    ],
    [
      'importFromVeintiuno',
      m => m.importFromVeintiuno(),
      'post',
      '/api/card-designs/import-veintiuno'
    ],
    [
      'removeFromVeintiuno',
      m => m.removeFromVeintiuno(),
      'delete',
      '/api/card-designs/import-veintiuno'
    ],
    [
      'createDesign',
      m => m.createDesign({ description: 'x', imageUrl: 'javascript:1' }),
      'post',
      '/api/card-designs'
    ],
    [
      'updateDesign',
      m => m.updateDesign('d1', { description: 'x' }),
      'put',
      '/api/card-designs/d1'
    ]
  ])(
    "%s rejects with the server's message and exposes it as error instead of returning a design",
    async (_name, call, method, path) => {
      respondError(method, path, 400, 'Image URL must be http(s)', 'VALIDATION')
      const { result } = renderHook(() => useDesignMutations())

      let failure: unknown
      await act(async () => {
        failure = await call(result.current).catch(e => e)
      })

      expect(failure).toBeInstanceOf(ApiClientError)
      expect(failure).toMatchObject({
        status: 400,
        code: 'VALIDATION',
        message: 'Image URL must be http(s)'
      })
      expect(result.current.error).toBe(failure)
      expect(result.current.loading).toBe(false)
    }
  )

  it('reports which operation is running while a veintiuno import is in flight', async () => {
    respond('post', '/api/card-designs/import-veintiuno', { success: true })
    const { result } = renderHook(() => useDesignMutations())

    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.importFromVeintiuno()
    })

    expect(result.current).toMatchObject({
      loading: true,
      importingVeintiuno: true,
      importing: false,
      creating: false
    })
    await act(async () => {
      await pending
    })
    expect(result.current.loading).toBe(false)
  })
})
