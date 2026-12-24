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
import { clearApiCache, useApi } from '@/lib/client/hooks/use-api'
import {
  useLiveRemoteWalletBalance,
  useRemoteWallet,
  useRemoteWalletBalance,
  useRemoteWalletConnectionString,
  useRemoteWalletMutations,
  useRemoteWallets
} from '@/lib/client/hooks/use-remote-wallets'

const LIST = '/api/remote-wallets'
const WALLET = { id: 'w1', name: 'Main', type: 'NWC', status: 'ACTIVE' }

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('remote wallet reads', () => {
  it("exposes the caller's wallets after loading them with the session token", async () => {
    const seen = respond('get', LIST, [WALLET])

    const { result } = renderHook(() => useRemoteWallets())

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual([WALLET]))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      { method: 'GET', path: LIST, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('sends the status and type filters as query parameters', async () => {
    const seen = respond('get', LIST, [])

    const { result } = renderHook(() =>
      useRemoteWallets({ status: 'REVOKED', type: 'NWC' })
    )

    await waitFor(() => expect(result.current.data).toEqual([]))
    expect(seen.map(r => r.path)).toEqual([`${LIST}?status=REVOKED&type=NWC`])
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Insufficient permissions'],
    [500, 'Request failed (500)']
  ])(
    'exposes an error and no wallets when the server answers %i',
    async (status, message) => {
      respondError('get', LIST, status)

      const { result } = renderHook(() => useRemoteWallets())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no wallets when the network fails', async () => {
    respondNetworkFailure('get', LIST)

    const { result } = renderHook(() => useRemoteWallets())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })

  it('loads one wallet, its balance and its connection string by id', async () => {
    respond('get', `${LIST}/w1`, WALLET)
    respond('get', `${LIST}/w1/balance`, { balanceSats: 2100, reachable: true })
    respond('get', `${LIST}/w1/connection-string`, {
      connectionString: 'nostr+walletconnect://x'
    })

    const { result } = renderHook(() => ({
      wallet: useRemoteWallet('w1'),
      balance: useRemoteWalletBalance('w1'),
      secret: useRemoteWalletConnectionString('w1')
    }))

    await waitFor(() => {
      expect(result.current.wallet.data).toEqual(WALLET)
      expect(result.current.balance.data).toEqual({
        balanceSats: 2100,
        reachable: true
      })
      expect(result.current.secret.data).toEqual({
        connectionString: 'nostr+walletconnect://x'
      })
    })
  })

  it('makes no request and stays idle without a wallet id', async () => {
    const seen = respond('get', `${LIST}/*`, {})

    const { result } = renderHook(() => ({
      wallet: useRemoteWallet(null),
      balance: useRemoteWalletBalance(null),
      secret: useRemoteWalletConnectionString(null),
      live: useLiveRemoteWalletBalance(null, { pollMs: 10 })
    }))
    await settle(60)

    for (const read of Object.values(result.current)) {
      expect(read).toMatchObject({ data: null, loading: false, error: null })
    }
    expect(seen).toEqual([])
  })

  it('keeps the live balance current by polling at the given interval', async () => {
    const seen = respond('get', `${LIST}/w1/balance`, requests => ({
      balanceSats: requests.length * 100
    }))

    const { result, unmount } = renderHook(() =>
      useLiveRemoteWalletBalance('w1', { pollMs: 20 })
    )

    await waitFor(() =>
      expect(result.current.data?.balanceSats).toBeGreaterThanOrEqual(300)
    )
    unmount()
    const requestsAtUnmount = seen.length
    await settle(80)
    // One poll may already be in flight at unmount, no more than that.
    expect(seen.length).toBeLessThanOrEqual(requestsAtUnmount + 1)
  })
})

describe('useRemoteWalletMutations', () => {
  type Mutations = ReturnType<typeof useRemoteWalletMutations>

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'patch' | 'delete',
      string,
      unknown
    ]
  >([
    [
      'createWallet posts the name, type and driver config',
      m =>
        m.createWallet({
          name: 'Main',
          type: 'NWC',
          config: { connectionString: 'nostr+walletconnect://x' },
          isDefault: true
        }),
      'post',
      LIST,
      {
        name: 'Main',
        type: 'NWC',
        config: { connectionString: 'nostr+walletconnect://x' },
        isDefault: true
      }
    ],
    [
      'createLncurlWallet posts the requested name and default flag',
      m => m.createLncurlWallet({ name: 'Disposable', isDefault: true }),
      'post',
      `${LIST}/lncurl`,
      { name: 'Disposable', isDefault: true }
    ],
    [
      'createLncurlWallet without input posts an empty object',
      m => m.createLncurlWallet(),
      'post',
      `${LIST}/lncurl`,
      {}
    ],
    [
      'setPrimary patches isDefault',
      m => m.setPrimary('w1'),
      'patch',
      `${LIST}/w1`,
      { isDefault: true }
    ],
    [
      'restoreWallet reactivates without touching the primary address',
      m => m.restoreWallet('w1', false),
      'patch',
      `${LIST}/w1`,
      { status: 'ACTIVE' }
    ],
    [
      'restoreWallet can reactivate and make primary in one request',
      m => m.restoreWallet('w1', true),
      'patch',
      `${LIST}/w1`,
      { status: 'ACTIVE', isDefault: true }
    ],
    [
      'renameWallet patches the name',
      m => m.renameWallet('w1', 'Savings'),
      'patch',
      `${LIST}/w1`,
      { name: 'Savings' }
    ],
    [
      'setStatus patches the status',
      m => m.setStatus('w1', 'DISABLED'),
      'patch',
      `${LIST}/w1`,
      { status: 'DISABLED' }
    ],
    [
      'deleteWallet soft-deletes the wallet',
      m => m.deleteWallet('w1'),
      'delete',
      `${LIST}/w1`,
      null
    ],
    [
      'permanentlyDeleteWallet deletes with permanent=true',
      m => m.permanentlyDeleteWallet('w1'),
      'delete',
      `${LIST}/w1?permanent=true`,
      null
    ]
  ])(
    '%s and the wallet lists (filtered ones too) refetch',
    async (_name, call, method, path, body) => {
      const list = respond('get', LIST, [WALLET])
      const writes = respond(method, path.split('?')[0], WALLET)
      const { result } = renderHook(() => ({
        active: useRemoteWallets(),
        dead: useRemoteWallets({ status: 'DEAD' }),
        mutations: useRemoteWalletMutations()
      }))
      await waitFor(() => expect(list).toHaveLength(2))

      await act(async () => {
        await call(result.current.mutations)
      })

      expect(writes).toEqual([
        {
          method: method.toUpperCase(),
          path,
          body,
          authorization: `Bearer ${JWT}`
        }
      ])
      await waitFor(() => expect(list).toHaveLength(4))
      expect(list.map(r => r.path).sort()).toEqual([
        LIST,
        LIST,
        `${LIST}?status=DEAD`,
        `${LIST}?status=DEAD`
      ])
      expect(result.current.mutations).toMatchObject({
        loading: false,
        error: null
      })
    }
  )

  it('returns the wallet the server created', async () => {
    respond('post', LIST, { ...WALLET, id: 'w9' }, 201)
    const { result } = renderHook(() => useRemoteWalletMutations())

    let created: unknown
    await act(async () => {
      created = await result.current.createWallet({
        name: 'Main',
        type: 'NWC',
        config: {}
      })
    })

    expect(created).toEqual({ ...WALLET, id: 'w9' })
  })

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'patch' | 'delete',
      string
    ]
  >([
    [
      'createLncurlWallet',
      m => m.createLncurlWallet(),
      'post',
      `${LIST}/lncurl`
    ],
    ['setPrimary', m => m.setPrimary('w1'), 'patch', `${LIST}/w1`],
    ['restoreWallet', m => m.restoreWallet('w1', true), 'patch', `${LIST}/w1`],
    ['renameWallet', m => m.renameWallet('w1', 'x'), 'patch', `${LIST}/w1`],
    ['deleteWallet', m => m.deleteWallet('w1'), 'delete', `${LIST}/w1`],
    [
      'permanentlyDeleteWallet',
      m => m.permanentlyDeleteWallet('w1'),
      'delete',
      `${LIST}/w1`
    ]
  ])(
    '%s also refetches the address list and the profile, whose routing it can change',
    async (_name, call, method, path) => {
      const addresses = respond('get', '/api/wallet/addresses', [])
      const me = respond('get', '/api/users/me', {})
      respond(method, path, WALLET)
      const { result } = renderHook(() => ({
        addresses: useApi('/api/wallet/addresses'),
        me: useApi('/api/users/me'),
        mutations: useRemoteWalletMutations()
      }))
      await waitFor(() => {
        expect(addresses).toHaveLength(1)
        expect(me).toHaveLength(1)
      })

      await act(async () => {
        await call(result.current.mutations)
      })

      await waitFor(() => {
        expect(addresses).toHaveLength(2)
        expect(me).toHaveLength(2)
      })
    }
  )

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'patch' | 'delete',
      string
    ]
  >([
    [
      'createWallet',
      m => m.createWallet({ name: 'Main', type: 'NWC', config: {} }),
      'post',
      LIST
    ],
    [
      'createLncurlWallet',
      m => m.createLncurlWallet(),
      'post',
      `${LIST}/lncurl`
    ],
    ['setPrimary', m => m.setPrimary('w1'), 'patch', `${LIST}/w1`],
    ['restoreWallet', m => m.restoreWallet('w1', false), 'patch', `${LIST}/w1`],
    ['renameWallet', m => m.renameWallet('w1', 'Main'), 'patch', `${LIST}/w1`],
    ['setStatus', m => m.setStatus('w1', 'ACTIVE'), 'patch', `${LIST}/w1`],
    ['deleteWallet', m => m.deleteWallet('w1'), 'delete', `${LIST}/w1`],
    [
      'permanentlyDeleteWallet',
      m => m.permanentlyDeleteWallet('w1'),
      'delete',
      `${LIST}/w1`
    ]
  ])(
    "%s rejects with the server's message, exposes it as error, and leaves the list as it was",
    async (_name, call, method, path) => {
      const list = respond('get', LIST, [WALLET])
      respondError(method, path, 409, 'Wallet name already in use', 'CONFLICT')
      const { result } = renderHook(() => ({
        list: useRemoteWallets(),
        mutations: useRemoteWalletMutations()
      }))
      await waitFor(() => expect(result.current.list.data).toEqual([WALLET]))

      let failure: unknown
      await act(async () => {
        failure = await call(result.current.mutations).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 409,
        code: 'CONFLICT',
        message: 'Wallet name already in use'
      })
      expect(result.current.mutations.error).toBe(failure)
      expect(result.current.mutations.loading).toBe(false)
      expect(result.current.list.data).toEqual([WALLET])
      expect(list).toHaveLength(1)
    }
  )
})
