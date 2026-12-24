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

// happy-dom has no WebAuthn: the link ceremony is the boundary, its error
// translation stays real.
vi.mock('@/lib/client/passkey-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-api')>()),
  linkPasskey: vi.fn()
}))

import { ApiClientError } from '@/lib/client/api-client'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { usePasskeys } from '@/lib/client/hooks/use-passkeys'
import { linkPasskey, PasskeyError } from '@/lib/client/passkey-api'

const PATH = '/api/auth/passkey/credentials'
const CREDENTIAL = { id: 'cred/1', label: 'Phone', backedUp: true }
const LOADED = {
  credentials: [CREDENTIAL],
  hasManagedKey: true,
  managedKeyExported: true
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  vi.mocked(linkPasskey).mockReset()
})

describe('usePasskeys list', () => {
  it("exposes the caller's passkeys and custody flags after loading them", async () => {
    const seen = respond('get', PATH, LOADED)

    const { result } = renderHook(() => usePasskeys())

    expect(result.current.loading).toBe(true)
    expect(result.current.credentials).toEqual([])
    await waitFor(() =>
      expect(result.current.credentials).toEqual([CREDENTIAL])
    )
    expect(result.current).toMatchObject({
      hasManagedKey: true,
      managedKeyExported: true,
      loading: false,
      error: null
    })
    expect(seen).toEqual([
      { method: 'GET', path: PATH, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('makes no request and exposes an empty list while signed out', async () => {
    auth.status = 'unauthenticated'
    auth.jwt = null
    const seen = respond('get', PATH, LOADED)

    const { result } = renderHook(() => usePasskeys())
    await settle()

    expect(result.current).toMatchObject({
      credentials: [],
      hasManagedKey: false,
      managedKeyExported: false,
      loading: false,
      error: null
    })
    expect(seen).toEqual([])
  })

  it.each([
    [401, 'Unauthorized'],
    [500, 'Request failed (500)']
  ])(
    'exposes an error and an empty list when the server answers %i',
    async (status, message) => {
      respondError('get', PATH, status)

      const { result } = renderHook(() => usePasskeys())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.credentials).toEqual([])
      expect(result.current.hasManagedKey).toBe(false)
    }
  )

  it('exposes an error and an empty list when the network fails', async () => {
    respondNetworkFailure('get', PATH)

    const { result } = renderHook(() => usePasskeys())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.credentials).toEqual([])
  })
})

describe('usePasskeys mutations', () => {
  it('links a new passkey with the session token and the list refetches to include it', async () => {
    const added = { id: 'cred2', label: null }
    const list = respond('get', PATH, requests => ({
      ...LOADED,
      credentials: requests.length === 1 ? [CREDENTIAL] : [CREDENTIAL, added]
    }))
    vi.mocked(linkPasskey).mockResolvedValue(added as never)
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    let returned: unknown
    await act(async () => {
      returned = await result.current.addPasskey()
    })

    expect(returned).toEqual(added)
    expect(linkPasskey).toHaveBeenCalledExactlyOnceWith(JWT)
    await waitFor(() =>
      expect(result.current.credentials).toEqual([CREDENTIAL, added])
    )
    expect(list).toHaveLength(2)
    expect(result.current.adding).toBe(false)
  })

  it('reports that a link ceremony is in progress until it settles', async () => {
    respond('get', PATH, LOADED)
    let finish: (value: never) => void = () => {}
    vi.mocked(linkPasskey).mockReturnValue(
      new Promise(resolve => (finish = resolve))
    )
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.addPasskey()
    })
    expect(result.current.adding).toBe(true)

    await act(async () => {
      finish({ id: 'cred2' } as never)
      await pending
    })
    expect(result.current.adding).toBe(false)
  })

  it('refuses to start a link ceremony without a session', async () => {
    auth.jwt = null
    respond('get', PATH, LOADED)
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    await expect(result.current.addPasskey()).rejects.toThrow('Not signed in')
    expect(linkPasskey).not.toHaveBeenCalled()
  })

  it('rejects with user-facing copy when the passkey prompt is cancelled, and does not refetch', async () => {
    const list = respond('get', PATH, LOADED)
    vi.mocked(linkPasskey).mockRejectedValue(
      new DOMException('The operation was aborted', 'NotAllowedError')
    )
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    let failure: unknown
    await act(async () => {
      failure = await result.current.addPasskey().catch(e => e)
    })
    await settle()

    expect(failure).toBeInstanceOf(PasskeyError)
    expect(failure).toMatchObject({ kind: 'cancelled' })
    expect(result.current.adding).toBe(false)
    expect(result.current.credentials).toEqual([CREDENTIAL])
    expect(list).toHaveLength(1)
  })

  it('renames a passkey under its URL-encoded id and the list refetches', async () => {
    const renamed = { ...CREDENTIAL, label: 'Laptop' }
    const list = respond('get', PATH, requests => ({
      ...LOADED,
      credentials: [requests.length === 1 ? CREDENTIAL : renamed]
    }))
    const patches = respond('patch', `${PATH}/:id`, { credential: renamed })
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    let returned: unknown
    await act(async () => {
      returned = await result.current.renameCredential('cred/1', 'Laptop')
    })

    expect(returned).toEqual({ credential: renamed })
    expect(patches).toEqual([
      {
        method: 'PATCH',
        path: `${PATH}/cred%2F1`,
        body: { label: 'Laptop' },
        authorization: `Bearer ${JWT}`
      }
    ])
    await waitFor(() => expect(result.current.credentials).toEqual([renamed]))
    expect(list).toHaveLength(2)
    expect(result.current.renaming).toBe(false)
  })

  it('deletes a passkey under its URL-encoded id and the list refetches without it', async () => {
    const list = respond('get', PATH, requests => ({
      ...LOADED,
      credentials: requests.length === 1 ? [CREDENTIAL] : []
    }))
    const deletes = respond('delete', `${PATH}/:id`, {
      message: 'Deleted',
      id: 'cred/1'
    })
    const { result } = renderHook(() => usePasskeys())
    await waitFor(() => expect(result.current.credentials).toHaveLength(1))

    await act(async () => {
      await result.current.deleteCredential('cred/1')
    })

    expect(deletes).toMatchObject([
      { method: 'DELETE', path: `${PATH}/cred%2F1`, body: null }
    ])
    await waitFor(() => expect(result.current.credentials).toEqual([]))
    expect(list).toHaveLength(2)
    expect(result.current.deleting).toBe(false)
  })

  it.each<
    [
      string,
      (p: ReturnType<typeof usePasskeys>) => Promise<unknown>,
      'patch' | 'delete'
    ]
  >([
    ['renameCredential', p => p.renameCredential('c1', 'x'), 'patch'],
    ['deleteCredential', p => p.deleteCredential('c1'), 'delete']
  ])(
    "%s rejects with the server's message and the list keeps the passkey",
    async (_name, call, method) => {
      const list = respond('get', PATH, LOADED)
      respondError(
        method,
        `${PATH}/c1`,
        409,
        'Cannot remove your only sign-in method'
      )
      const { result } = renderHook(() => usePasskeys())
      await waitFor(() => expect(result.current.credentials).toHaveLength(1))

      let failure: unknown
      await act(async () => {
        failure = await call(result.current).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 409,
        message: 'Cannot remove your only sign-in method'
      })
      expect(result.current).toMatchObject({ renaming: false, deleting: false })
      expect(result.current.credentials).toEqual([CREDENTIAL])
      expect(list).toHaveLength(1)
    }
  )
})
