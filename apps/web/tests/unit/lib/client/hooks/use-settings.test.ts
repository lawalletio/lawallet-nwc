import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'
import { useSettings, useUpdateSettings } from '@/lib/client/hooks/use-settings'

const PATH = '/api/settings'
const SETTINGS = {
  domain: 'wallet.test',
  community_name: 'Test',
  hasRoot: true
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useSettings', () => {
  it('exposes the settings after loading them with the session token', async () => {
    const seen = respond('get', PATH, SETTINGS)

    const { result } = renderHook(() => useSettings())

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual(SETTINGS))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      { method: 'GET', path: PATH, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('still loads the public branding, without a token, before sign-in', async () => {
    auth.status = 'unauthenticated'
    auth.pubkey = null
    auth.role = null
    auth.jwt = null
    const seen = respond('get', PATH, { community_name: 'Test' })

    const { result } = renderHook(() => useSettings())

    await waitFor(() =>
      expect(result.current.data).toEqual({ community_name: 'Test' })
    )
    expect(seen).toMatchObject([{ path: PATH, authorization: null }])
  })

  it('makes no request when disabled', async () => {
    const seen = respond('get', PATH, SETTINGS)

    const { result } = renderHook(() => useSettings(false))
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
    'exposes an error and no settings when the server answers %i',
    async (status, message) => {
      respondError('get', PATH, status)

      const { result } = renderHook(() => useSettings())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no settings when the network fails', async () => {
    respondNetworkFailure('get', PATH)

    const { result } = renderHook(() => useSettings())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })
})

describe('useUpdateSettings', () => {
  it('posts the changed keys, and the mounted settings follow once the server announces the change', async () => {
    const reads = respond('get', PATH, requests =>
      requests.length === 1 ? SETTINGS : { ...SETTINGS, community_name: 'New' }
    )
    const posts = respond('post', PATH, { success: true })
    const { result } = renderHook(() => ({
      settings: useSettings(),
      update: useUpdateSettings()
    }))
    await waitFor(() => expect(result.current.settings.data).toEqual(SETTINGS))

    await act(async () => {
      await result.current.update.updateSettings({ community_name: 'New' })
    })

    expect(posts).toEqual([
      {
        method: 'POST',
        path: PATH,
        body: { community_name: 'New' },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(result.current.update).toMatchObject({ loading: false, error: null })

    // The route emits `settings:updated`; the hook itself does not refetch.
    act(() => bumpSSEVersions(['settings:updated']))
    await waitFor(() =>
      expect(result.current.settings.data?.community_name).toBe('New')
    )
    expect(reads).toHaveLength(2)
  })

  it("rejects with the server's message, exposes it as error, and the mounted settings keep their values", async () => {
    const reads = respond('get', PATH, SETTINGS)
    respondError('post', PATH, 400, 'Invalid domain', 'VALIDATION')
    const { result } = renderHook(() => ({
      settings: useSettings(),
      update: useUpdateSettings()
    }))
    await waitFor(() => expect(result.current.settings.data).toEqual(SETTINGS))

    let failure: unknown
    await act(async () => {
      failure = await result.current.update
        .updateSettings({ domain: 'not a domain' })
        .catch(e => e)
    })
    await settle()

    expect(failure).toMatchObject({
      status: 400,
      code: 'VALIDATION',
      message: 'Invalid domain'
    })
    expect(result.current.update.error).toBe(failure)
    expect(result.current.update.loading).toBe(false)
    expect(result.current.settings.data).toEqual(SETTINGS)
    expect(reads).toHaveLength(1)
  })
})
