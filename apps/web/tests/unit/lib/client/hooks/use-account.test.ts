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
import { useAccount } from '@/lib/client/hooks/use-account'

const PATH = '/api/account'
const PK = 'a'.repeat(64)
const ACCOUNT = {
  identities: [{ pubkey: PK, isPrimary: true, label: null }],
  credentials: [{ id: 'cred1' }],
  emails: [{ email: 'a@b.test' }],
  hasManagedKey: true,
  managedKeyExported: false
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useAccount summary', () => {
  it('exposes the identities, passkeys, emails and custody flags of the account after loading', async () => {
    const seen = respond('get', PATH, ACCOUNT)

    const { result } = renderHook(() => useAccount())

    expect(result.current.loading).toBe(true)
    expect(result.current.account).toBeNull()
    await waitFor(() => expect(result.current.account).toEqual(ACCOUNT))
    expect(result.current).toMatchObject({
      identities: ACCOUNT.identities,
      credentials: ACCOUNT.credentials,
      emails: ACCOUNT.emails,
      hasManagedKey: true,
      managedKeyExported: false,
      loading: false,
      error: null
    })
    expect(seen).toEqual([
      { method: 'GET', path: PATH, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('makes no request and exposes an empty account while signed out', async () => {
    auth.status = 'unauthenticated'
    auth.jwt = null
    const seen = respond('get', PATH, ACCOUNT)

    const { result } = renderHook(() => useAccount())
    await settle()

    expect(result.current).toMatchObject({
      account: null,
      identities: [],
      credentials: [],
      emails: [],
      hasManagedKey: false,
      managedKeyExported: false,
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
    'exposes an error and an empty account when the server answers %i',
    async (status, message) => {
      respondError('get', PATH, status)

      const { result } = renderHook(() => useAccount())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.account).toBeNull()
      expect(result.current.identities).toEqual([])
    }
  )

  it('exposes an error and an empty account when the network fails', async () => {
    respondNetworkFailure('get', PATH)

    const { result } = renderHook(() => useAccount())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.account).toBeNull()
  })
})

describe('useAccount mutations', () => {
  it('promotes an identity to primary, refetches the account, and re-mints the session', async () => {
    const list = respond('get', PATH, ACCOUNT)
    const patches = respond('patch', `${PATH}/identities/${PK}`, {})
    const { result } = renderHook(() => useAccount())
    await waitFor(() => expect(result.current.account).not.toBeNull())

    let reminted: unknown
    await act(async () => {
      reminted = await result.current.setPrimary(PK)
    })

    expect(reminted).toBe(true)
    expect(patches).toEqual([
      {
        method: 'PATCH',
        path: `${PATH}/identities/${PK}`,
        body: { isPrimary: true },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(auth.refreshSession).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(list).toHaveLength(2))
    expect(result.current.updating).toBe(false)
  })

  it.each([
    ['cannot re-mint (signer-less session)', () => Promise.resolve(false)],
    ['fails to re-mint', () => Promise.reject(new Error('signer locked'))]
  ])(
    'setPrimary resolves false, without throwing, when the session %s',
    async (_name, remint) => {
      respond('get', PATH, ACCOUNT)
      respond('patch', `${PATH}/identities/${PK}`, {})
      auth.refreshSession.mockImplementation(remint)
      const { result } = renderHook(() => useAccount())
      await waitFor(() => expect(result.current.account).not.toBeNull())

      let reminted: unknown
      await act(async () => {
        reminted = await result.current.setPrimary(PK)
      })

      expect(reminted).toBe(false)
    }
  )

  it('does not re-mint the session or refetch when the server refuses the new primary', async () => {
    const list = respond('get', PATH, ACCOUNT)
    respondError(
      'patch',
      `${PATH}/identities/${PK}`,
      403,
      'Export the custodied key first'
    )
    const { result } = renderHook(() => useAccount())
    await waitFor(() => expect(result.current.account).not.toBeNull())

    let failure: unknown
    await act(async () => {
      failure = await result.current.setPrimary(PK).catch(e => e)
    })
    await settle()

    expect(failure).toMatchObject({
      status: 403,
      message: 'Export the custodied key first'
    })
    expect(auth.refreshSession).not.toHaveBeenCalled()
    expect(result.current.account).toEqual(ACCOUNT)
    expect(list).toHaveLength(1)
    expect(result.current.updating).toBe(false)
  })

  it.each([['Work key'], [null]])(
    'renames an identity to %j and the account refetches',
    async label => {
      const list = respond('get', PATH, ACCOUNT)
      const patches = respond('patch', `${PATH}/identities/${PK}`, {})
      const { result } = renderHook(() => useAccount())
      await waitFor(() => expect(list).toHaveLength(1))

      await act(async () => {
        await result.current.renameIdentity(PK, label)
      })

      expect(patches).toMatchObject([
        { method: 'PATCH', path: `${PATH}/identities/${PK}`, body: { label } }
      ])
      expect(auth.refreshSession).not.toHaveBeenCalled()
      await waitFor(() => expect(list).toHaveLength(2))
    }
  )

  it('unlinks an identity and the account refetches without it', async () => {
    const list = respond('get', PATH, requests =>
      requests.length === 1 ? ACCOUNT : { ...ACCOUNT, identities: [] }
    )
    const deletes = respond('delete', `${PATH}/identities/${PK}`, {
      message: 'Unlinked',
      pubkey: PK
    })
    const { result } = renderHook(() => useAccount())
    await waitFor(() => expect(result.current.identities).toHaveLength(1))

    await act(async () => {
      await result.current.unlinkIdentity(PK)
    })

    expect(deletes).toMatchObject([
      { method: 'DELETE', path: `${PATH}/identities/${PK}`, body: null }
    ])
    await waitFor(() => expect(result.current.identities).toEqual([]))
    expect(list).toHaveLength(2)
    expect(result.current.unlinking).toBe(false)
  })

  it('requests an email confirmation link in the given locale, without refetching the account yet', async () => {
    const list = respond('get', PATH, ACCOUNT)
    const posts = respond('post', `${PATH}/emails`, { ok: true })
    const { result } = renderHook(() => useAccount())
    await waitFor(() => expect(result.current.account).not.toBeNull())

    await act(async () => {
      await result.current.linkEmail('new@b.test', 'es')
    })
    await settle()

    expect(posts).toMatchObject([
      {
        method: 'POST',
        path: `${PATH}/emails`,
        body: { email: 'new@b.test', locale: 'es' }
      }
    ])
    // Nothing is linked until the emailed link is opened.
    expect(list).toHaveLength(1)
    expect(result.current.linkingEmail).toBe(false)
  })

  it('unlinks an email under its URL-encoded address and the account refetches without it', async () => {
    const list = respond('get', PATH, requests =>
      requests.length === 1 ? ACCOUNT : { ...ACCOUNT, emails: [] }
    )
    const deletes = respond('delete', `${PATH}/emails/:email`, {
      deleted: true
    })
    const { result } = renderHook(() => useAccount())
    await waitFor(() => expect(result.current.emails).toHaveLength(1))

    await act(async () => {
      await result.current.unlinkEmail('a+tag@b.test')
    })

    expect(deletes).toMatchObject([
      { method: 'DELETE', path: `${PATH}/emails/a%2Btag%40b.test`, body: null }
    ])
    await waitFor(() => expect(result.current.emails).toEqual([]))
    expect(list).toHaveLength(2)
    expect(result.current.unlinkingEmail).toBe(false)
  })

  it.each<
    [
      string,
      (a: ReturnType<typeof useAccount>) => Promise<unknown>,
      'patch' | 'post' | 'delete',
      string
    ]
  >([
    [
      'renameIdentity',
      a => a.renameIdentity(PK, 'x'),
      'patch',
      `${PATH}/identities/${PK}`
    ],
    [
      'unlinkIdentity',
      a => a.unlinkIdentity(PK),
      'delete',
      `${PATH}/identities/${PK}`
    ],
    ['linkEmail', a => a.linkEmail('new@b.test'), 'post', `${PATH}/emails`],
    ['unlinkEmail', a => a.unlinkEmail('x'), 'delete', `${PATH}/emails/x`]
  ])(
    "%s rejects with the server's message and the account stays as it was",
    async (_name, call, method, path) => {
      const list = respond('get', PATH, ACCOUNT)
      respondError(method, path, 409, 'Cannot remove the last identity')
      const { result } = renderHook(() => useAccount())
      await waitFor(() => expect(result.current.account).not.toBeNull())

      let failure: unknown
      await act(async () => {
        failure = await call(result.current).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 409,
        message: 'Cannot remove the last identity'
      })
      expect(result.current).toMatchObject({
        updating: false,
        unlinking: false,
        linkingEmail: false,
        unlinkingEmail: false
      })
      expect(result.current.account).toEqual(ACCOUNT)
      expect(list).toHaveLength(1)
    }
  )
})
