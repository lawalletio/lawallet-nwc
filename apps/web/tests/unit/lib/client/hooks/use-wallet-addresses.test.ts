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
  useAddressInvoices,
  useAddressMutations,
  useMyAddress,
  useMyAddresses,
  useProxyForwardingMutations,
  useProxyPendingBalance,
  useProxyPendingBalanceMutation
} from '@/lib/client/hooks/use-wallet-addresses'

const ALICE = { username: 'alice', mode: 'IDLE', isPrimary: true }
const LIST = '/api/wallet/addresses'

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('address reads', () => {
  it("exposes the caller's addresses after loading them with the session token", async () => {
    const seen = respond('get', LIST, [ALICE])

    const { result } = renderHook(() => useMyAddresses())

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual([ALICE]))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      { method: 'GET', path: LIST, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Insufficient permissions'],
    [500, 'Request failed (500)']
  ])(
    'exposes an error and no addresses when the server answers %i',
    async (status, message) => {
      respondError('get', LIST, status)

      const { result } = renderHook(() => useMyAddresses())

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no addresses when the network fails', async () => {
    respondNetworkFailure('get', LIST)

    const { result } = renderHook(() => useMyAddresses())

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })

  it('requests one address, its invoices and its pending balance under the URL-encoded username', async () => {
    const detail = respond('get', `${LIST}/:username`, { address: ALICE })
    const invoices = respond('get', `${LIST}/:username/invoices`, {
      invoices: [{ id: 'inv1' }]
    })
    const balance = respond('get', `${LIST}/:username/proxy-balance`, {
      pendingAmountMsats: '21000'
    })

    const { result } = renderHook(() => ({
      detail: useMyAddress('a/b c'),
      invoices: useAddressInvoices('a/b c'),
      balance: useProxyPendingBalance('a/b c')
    }))

    await waitFor(() => {
      expect(result.current.detail.data).toEqual({ address: ALICE })
      expect(result.current.invoices.data).toEqual({
        invoices: [{ id: 'inv1' }]
      })
      expect(result.current.balance.data).toEqual({
        pendingAmountMsats: '21000'
      })
    })
    expect(detail.map(r => r.path)).toEqual([`${LIST}/a%2Fb%20c`])
    expect(invoices.map(r => r.path)).toEqual([`${LIST}/a%2Fb%20c/invoices`])
    expect(balance.map(r => r.path)).toEqual([
      `${LIST}/a%2Fb%20c/proxy-balance`
    ])
  })

  it('makes no request and stays idle while the username is unknown', async () => {
    const seen = respond('get', `${LIST}/*`, {})

    const { result } = renderHook(() => ({
      detail: useMyAddress(null),
      invoices: useAddressInvoices(null),
      balance: useProxyPendingBalance(null)
    }))
    await settle()

    for (const read of Object.values(result.current)) {
      expect(read).toMatchObject({ data: null, loading: false, error: null })
    }
    expect(seen).toEqual([])
  })
})

describe('useProxyPendingBalanceMutation', () => {
  it('asks the server to forward the pending balance, then the balance and the invoices refetch', async () => {
    const balance = respond('get', `${LIST}/alice/proxy-balance`, requests => ({
      pendingPaymentCount: requests.length === 1 ? 2 : 0
    }))
    const invoices = respond('get', `${LIST}/alice/invoices`, { invoices: [] })
    const forwarded = {
      success: true,
      queued: 2,
      reconciliation: { claimed: 2, completed: 2, failed: 0 }
    }
    const posts = respond('post', `${LIST}/alice/proxy-balance`, forwarded)
    const { result } = renderHook(() => ({
      balance: useProxyPendingBalance('alice'),
      invoices: useAddressInvoices('alice'),
      mutation: useProxyPendingBalanceMutation('alice')
    }))
    await waitFor(() =>
      expect(result.current.balance.data).toEqual({ pendingPaymentCount: 2 })
    )

    let returned: unknown
    await act(async () => {
      returned = await result.current.mutation.forwardPending()
    })

    expect(returned).toEqual(forwarded)
    expect(posts).toMatchObject([
      { method: 'POST', path: `${LIST}/alice/proxy-balance`, body: null }
    ])
    await waitFor(() =>
      expect(result.current.balance.data).toEqual({ pendingPaymentCount: 0 })
    )
    await waitFor(() => expect(invoices).toHaveLength(2))
    expect(balance).toHaveLength(2)
    expect(result.current.mutation.forwardingPending).toBe(false)
  })

  it("exposes the server's refusal and refetches nothing when forwarding fails", async () => {
    const balance = respond('get', `${LIST}/alice/proxy-balance`, {
      pendingPaymentCount: 2
    })
    respondError(
      'post',
      `${LIST}/alice/proxy-balance`,
      409,
      'A forward is already in flight'
    )
    const { result } = renderHook(() => ({
      balance: useProxyPendingBalance('alice'),
      mutation: useProxyPendingBalanceMutation('alice')
    }))
    await waitFor(() => expect(result.current.balance.data).not.toBeNull())

    let failure: unknown
    await act(async () => {
      failure = await result.current.mutation.forwardPending().catch(e => e)
    })
    await settle()

    expect(failure).toMatchObject({
      status: 409,
      message: 'A forward is already in flight'
    })
    expect(result.current.mutation.forwardPendingError).toBe(failure)
    expect(result.current.mutation.forwardingPending).toBe(false)
    expect(result.current.balance.data).toEqual({ pendingPaymentCount: 2 })
    expect(balance).toHaveLength(1)
  })
})

describe('useProxyForwardingMutations', () => {
  const COMMAND = `${LIST}/alice/invoices/inv%2F1/forwarding`

  it('sends a retry command for the selected invoice and the invoices refetch', async () => {
    const invoices = respond('get', `${LIST}/alice/invoices`, { invoices: [] })
    const answer = { success: true, action: 'retry', payment: null }
    const posts = respond(
      'post',
      `${LIST}/alice/invoices/:invoiceId/forwarding`,
      answer
    )
    const { result } = renderHook(() => ({
      invoices: useAddressInvoices('alice'),
      mutation: useProxyForwardingMutations('alice', 'inv/1')
    }))
    await waitFor(() => expect(invoices).toHaveLength(1))

    let returned: unknown
    await act(async () => {
      returned = await result.current.mutation.retryForwarding()
    })

    expect(returned).toEqual(answer)
    expect(posts).toMatchObject([
      { method: 'POST', path: COMMAND, body: { action: 'retry' } }
    ])
    await waitFor(() => expect(invoices).toHaveLength(2))
  })

  it('sends the new destination when changing where a blocked payment goes', async () => {
    const posts = respond(
      'post',
      `${LIST}/alice/invoices/:invoiceId/forwarding`,
      { success: true, action: 'change_destination', payment: null }
    )
    const { result } = renderHook(() =>
      useProxyForwardingMutations('alice', 'inv/1')
    )

    await act(async () => {
      await result.current.changeDestination('bob@other.test')
    })

    expect(posts).toMatchObject([
      {
        method: 'POST',
        path: COMMAND,
        body: { action: 'change_destination', destination: 'bob@other.test' }
      }
    ])
  })

  it('refuses to send a command when no payment is selected', async () => {
    const posts = respond('post', `${LIST}/alice/invoices/*`, {})
    const { result } = renderHook(() =>
      useProxyForwardingMutations('alice', null)
    )

    await expect(result.current.retryForwarding()).rejects.toThrow(
      'No proxy payment selected'
    )
    await settle()
    expect(posts).toEqual([])
  })

  it("exposes the server's refusal and does not refetch the invoices when a retry fails", async () => {
    const invoices = respond('get', `${LIST}/alice/invoices`, { invoices: [] })
    respondError(
      'post',
      `${LIST}/alice/invoices/:invoiceId/forwarding`,
      409,
      'Outgoing attempt still unresolved'
    )
    const { result } = renderHook(() => ({
      invoices: useAddressInvoices('alice'),
      mutation: useProxyForwardingMutations('alice', 'inv/1')
    }))
    await waitFor(() => expect(invoices).toHaveLength(1))

    let failure: unknown
    await act(async () => {
      failure = await result.current.mutation.retryForwarding().catch(e => e)
    })
    await settle()

    expect(failure).toMatchObject({
      status: 409,
      message: 'Outgoing attempt still unresolved'
    })
    expect(result.current.mutation.recoveryError).toBe(failure)
    expect(result.current.mutation.recovering).toBe(false)
    expect(invoices).toHaveLength(1)
  })
})

describe('useAddressMutations', () => {
  type Mutations = ReturnType<typeof useAddressMutations>
  const ONE = `${LIST}/a%20b`

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'put' | 'delete',
      string,
      unknown
    ]
  >([
    [
      'createAddress posts the new username and mode',
      m => m.createAddress({ username: 'a b', mode: 'ALIAS' }),
      'post',
      LIST,
      { username: 'a b', mode: 'ALIAS' }
    ],
    [
      'updateAddress puts the new routing of the address',
      m => m.updateAddress('a b', { mode: 'CUSTOM_NWC', remoteWalletId: 'w1' }),
      'put',
      ONE,
      { mode: 'CUSTOM_NWC', remoteWalletId: 'w1' }
    ],
    [
      'setAsPrimary posts to the primary endpoint without a body',
      m => m.setAsPrimary('a b'),
      'post',
      `${ONE}/primary`,
      null
    ],
    [
      'deleteAddress deletes the address',
      m => m.deleteAddress('a b'),
      'delete',
      ONE,
      null
    ],
    [
      'setSilentPayment puts the BIP-352 address',
      m => m.setSilentPayment('a b', 'sp1qxyz'),
      'put',
      `${ONE}/silent-payment`,
      { address: 'sp1qxyz' }
    ],
    [
      'setSilentPayment with null deletes the record',
      m => m.setSilentPayment('a b', null),
      'delete',
      `${ONE}/silent-payment`,
      null
    ],
    [
      'setBolt12Offer puts the offer',
      m => m.setBolt12Offer('a b', 'lno1xyz'),
      'put',
      `${ONE}/bolt12-offer`,
      { address: 'lno1xyz' }
    ],
    [
      'setBolt12Offer with null deletes the offer',
      m => m.setBolt12Offer('a b', null),
      'delete',
      `${ONE}/bolt12-offer`,
      null
    ],
    [
      'setUsdtPolygon puts the Polygon address',
      m => m.setUsdtPolygon('a b', '0xabc'),
      'put',
      `${ONE}/usdt-polygon`,
      { address: '0xabc' }
    ],
    [
      'setUsdtPolygon with null deletes the Polygon address',
      m => m.setUsdtPolygon('a b', null),
      'delete',
      `${ONE}/usdt-polygon`,
      null
    ]
  ])(
    '%s, returns the answer, and the address list, the wallets and the profile refetch',
    async (_name, call, method, path, body) => {
      const answer = { username: 'a b', mode: 'ALIAS' }
      const list = respond('get', LIST, [ALICE])
      const wallets = respond('get', '/api/remote-wallets', [])
      const me = respond('get', '/api/users/me', {})
      const writes = respond(method, path.replace('a%20b', ':username'), answer)
      const { result } = renderHook(() => ({
        list: useMyAddresses(),
        wallets: useApi('/api/remote-wallets'),
        me: useApi('/api/users/me'),
        mutations: useAddressMutations()
      }))
      await waitFor(() => {
        expect(list).toHaveLength(1)
        expect(wallets).toHaveLength(1)
        expect(me).toHaveLength(1)
      })

      let returned: unknown
      await act(async () => {
        returned = await call(result.current.mutations)
      })

      expect(returned).toEqual(answer)
      expect(writes).toEqual([
        {
          method: method.toUpperCase(),
          path,
          body,
          authorization: `Bearer ${JWT}`
        }
      ])
      await waitFor(() => {
        expect(list).toHaveLength(2)
        expect(wallets).toHaveLength(2)
        expect(me).toHaveLength(2)
      })
      expect(result.current.mutations.error).toBeNull()
    }
  )

  it('refetches the open detail of the address that was updated', async () => {
    const detail = respond('get', `${LIST}/alice`, requests => ({
      address: { ...ALICE, mode: requests.length === 1 ? 'IDLE' : 'ALIAS' }
    }))
    respond('put', `${LIST}/alice`, { ...ALICE, mode: 'ALIAS' })
    const { result } = renderHook(() => ({
      detail: useMyAddress('alice'),
      mutations: useAddressMutations()
    }))
    await waitFor(() => expect(result.current.detail.data).not.toBeNull())

    await act(async () => {
      await result.current.mutations.updateAddress('alice', {
        mode: 'ALIAS',
        redirect: 'alice@other.test'
      })
    })

    await waitFor(() =>
      expect(result.current.detail.data).toEqual({
        address: { ...ALICE, mode: 'ALIAS' }
      })
    )
    expect(detail).toHaveLength(2)
  })

  it('probes an alias target without refetching the address list', async () => {
    const probeResult = { address: 'bob@other.test', canSave: true, checks: {} }
    const list = respond('get', LIST, [ALICE])
    const probes = respond('post', `${LIST}/alias-probe`, probeResult)
    const { result } = renderHook(() => ({
      list: useMyAddresses(),
      mutations: useAddressMutations()
    }))
    await waitFor(() => expect(list).toHaveLength(1))

    let returned: unknown
    await act(async () => {
      returned =
        await result.current.mutations.probeAliasAddress('bob@other.test')
    })
    await settle()

    expect(returned).toEqual(probeResult)
    expect(probes).toMatchObject([
      {
        method: 'POST',
        path: `${LIST}/alias-probe`,
        body: { address: 'bob@other.test' }
      }
    ])
    expect(list).toHaveLength(1)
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
      'createAddress',
      m => m.createAddress({ username: 'alice' }),
      'post',
      LIST
    ],
    [
      'updateAddress',
      m => m.updateAddress('alice', { mode: 'IDLE' }),
      'put',
      `${LIST}/alice`
    ],
    [
      'setAsPrimary',
      m => m.setAsPrimary('alice'),
      'post',
      `${LIST}/alice/primary`
    ],
    ['deleteAddress', m => m.deleteAddress('alice'), 'delete', `${LIST}/alice`],
    [
      'setSilentPayment',
      m => m.setSilentPayment('alice', 'sp1q'),
      'put',
      `${LIST}/alice/silent-payment`
    ],
    [
      'setBolt12Offer',
      m => m.setBolt12Offer('alice', 'lno1'),
      'put',
      `${LIST}/alice/bolt12-offer`
    ],
    [
      'setUsdtPolygon',
      m => m.setUsdtPolygon('alice', '0xabc'),
      'put',
      `${LIST}/alice/usdt-polygon`
    ],
    [
      'probeAliasAddress',
      m => m.probeAliasAddress('bob@other.test'),
      'post',
      `${LIST}/alias-probe`
    ]
  ])(
    "%s rejects with the server's message, exposes it as error, and leaves the list as it was",
    async (_name, call, method, path) => {
      const list = respond('get', LIST, [ALICE])
      respondError(method, path, 409, 'Username is taken', 'CONFLICT')
      const { result } = renderHook(() => ({
        list: useMyAddresses(),
        mutations: useAddressMutations()
      }))
      await waitFor(() => expect(result.current.list.data).toEqual([ALICE]))

      let failure: unknown
      await act(async () => {
        failure = await call(result.current.mutations).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 409,
        code: 'CONFLICT',
        message: 'Username is taken'
      })
      expect(result.current.mutations.error).toBe(failure)
      expect(result.current.mutations).toMatchObject({
        creating: false,
        updating: false,
        probingAlias: false,
        settingPrimary: false,
        deleting: false,
        savingSilentPayment: false,
        savingBolt12Offer: false,
        savingUsdtPolygon: false
      })
      expect(result.current.list.data).toEqual([ALICE])
      expect(list).toHaveLength(1)
    }
  )
})
