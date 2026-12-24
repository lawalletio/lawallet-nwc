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
import {
  useRemoteWalletForwardActivity,
  useRemoteWalletForwardingMap,
  useRemoteWalletForwardingMutations,
  useRemoteWalletForwardReceipts,
  useRemoteWalletPayment,
  useRemoteWalletReceiveAction
} from '@/lib/client/hooks/use-remote-wallet-forwarding'

const W = '/api/remote-wallets/w1'
const MAP = '/api/remote-wallets/forwarding-map'
const ACTION = `${W}/receive-action`
const RECEIPTS = `${W}/forwarding-receipts`
const ACTIVITY = `${W}/forwarding-activity`
const DESTINATIONS = [{ address: 'bob@other.test', allocationBps: 10_000 }]

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('forwarding reads', () => {
  it('exposes the receive action of a wallet after loading it with the session token', async () => {
    const action = { walletId: 'w1', enabled: true, pendingReceipts: 2 }
    const seen = respond('get', ACTION, action)

    const { result } = renderHook(() => useRemoteWalletReceiveAction('w1'))

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual(action))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      {
        method: 'GET',
        path: ACTION,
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
    'exposes an error and no receive action when the server answers %i',
    async (status, message) => {
      respondError('get', ACTION, status)

      const { result } = renderHook(() => useRemoteWalletReceiveAction('w1'))

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no receive action when the network fails', async () => {
    respondNetworkFailure('get', ACTION)

    const { result } = renderHook(() => useRemoteWalletReceiveAction('w1'))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })

  it('loads the forwarding map used by the connection graph', async () => {
    const map = {
      actions: [{ walletId: 'w1', enabled: true, destinations: DESTINATIONS }]
    }
    respond('get', MAP, map)

    const { result } = renderHook(() => useRemoteWalletForwardingMap())

    await waitFor(() => expect(result.current.data).toEqual(map))
  })

  it('sends the receipt status filter, cursor and page size as query parameters', async () => {
    const page = { receipts: [{ id: 'r1' }], nextCursor: 'c2' }
    const seen = respond('get', RECEIPTS, page)

    const { result } = renderHook(() =>
      useRemoteWalletForwardReceipts('w1', {
        status: 'BLOCKED',
        cursor: 'c1',
        limit: 25
      })
    )

    await waitFor(() => expect(result.current.data).toEqual(page))
    expect(seen.map(r => r.path)).toEqual([
      `${RECEIPTS}?status=BLOCKED&cursor=c1&limit=25`
    ])
  })

  it('requests the first receipts page without a query string when no option is set', async () => {
    const seen = respond('get', RECEIPTS, { receipts: [], nextCursor: null })

    const { result } = renderHook(() =>
      useRemoteWalletForwardReceipts('w1', { cursor: null })
    )

    await waitFor(() => expect(result.current.data).not.toBeNull())
    expect(seen.map(r => r.path)).toEqual([RECEIPTS])
  })

  it('sends the activity cursor and page size as query parameters', async () => {
    const page = { activity: [{ id: 'a1' }], nextCursor: null }
    const seen = respond('get', ACTIVITY, page)

    const { result } = renderHook(() =>
      useRemoteWalletForwardActivity('w1', { cursor: 'c9', limit: 10 })
    )

    await waitFor(() => expect(result.current.data).toEqual(page))
    expect(seen.map(r => r.path)).toEqual([`${ACTIVITY}?cursor=c9&limit=10`])
  })

  it('loads the zap details of one payment by its hash', async () => {
    const seen = respond('get', `${W}/payments/:hash`, { zap: null })

    const { result } = renderHook(() => useRemoteWalletPayment('w1', 'abc123'))

    await waitFor(() => expect(result.current.data).toEqual({ zap: null }))
    expect(seen.map(r => r.path)).toEqual([`${W}/payments/abc123`])
  })

  it('makes no request while the wallet or the payment hash is unknown', async () => {
    const seen = respond('get', '/api/remote-wallets/*', {})

    const { result } = renderHook(() => ({
      action: useRemoteWalletReceiveAction(null),
      receipts: useRemoteWalletForwardReceipts(null),
      activity: useRemoteWalletForwardActivity(null),
      noWallet: useRemoteWalletPayment(null, 'abc123'),
      noHash: useRemoteWalletPayment('w1', null)
    }))
    await settle()

    for (const read of Object.values(result.current)) {
      expect(read).toMatchObject({ data: null, loading: false, error: null })
    }
    expect(seen).toEqual([])
  })
})

describe('useRemoteWalletForwardingMutations', () => {
  type Mutations = ReturnType<typeof useRemoteWalletForwardingMutations>
  const CONFIG = { feeBps: 100, baseFeeSats: 1, destinations: DESTINATIONS }

  /** Mounts every forwarding read of the wallet next to the mutations. */
  function mountAll() {
    const reads = {
      action: respond('get', ACTION, { walletId: 'w1' }),
      receipts: respond('get', RECEIPTS, { receipts: [], nextCursor: null }),
      activity: respond('get', ACTIVITY, { activity: [], nextCursor: null }),
      map: respond('get', MAP, { actions: [] })
    }
    const hook = renderHook(() => ({
      action: useRemoteWalletReceiveAction('w1'),
      receipts: useRemoteWalletForwardReceipts('w1', { status: 'BLOCKED' }),
      activity: useRemoteWalletForwardActivity('w1', { limit: 10 }),
      map: useRemoteWalletForwardingMap(),
      mutations: useRemoteWalletForwardingMutations('w1')
    }))
    const counts = () => Object.values(reads).map(seen => seen.length)
    return { ...hook, reads, counts }
  }

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'put' | 'patch' | 'post',
      string,
      unknown,
      boolean
    ]
  >([
    [
      'configure puts the fee and the destinations',
      m => m.configure({ ...CONFIG, enabled: true }),
      'put',
      ACTION,
      { ...CONFIG, enabled: true },
      true
    ],
    [
      'setEnabled patches the enabled flag',
      m => m.setEnabled(false),
      'patch',
      ACTION,
      { enabled: false },
      true
    ],
    [
      'retryReceipt posts an empty body to retry every leg',
      m => m.retryReceipt('r1'),
      'post',
      `${RECEIPTS}/r1/retry`,
      {},
      false
    ],
    [
      'retryReceipt posts the chosen legs',
      m => m.retryReceipt('r1', ['leg1', 'leg2']),
      'post',
      `${RECEIPTS}/r1/retry`,
      { legIds: ['leg1', 'leg2'] },
      false
    ],
    [
      'forceForward posts to the force endpoint',
      m => m.forceForward(),
      'post',
      `${ACTION}/force`,
      {},
      false
    ]
  ])(
    '%s, returns the answer, and the receive action, receipts and activity refetch',
    async (_name, call, method, path, body, refetchesMap) => {
      const answer = { accepted: true }
      const { result, reads, counts } = mountAll()
      const writes = respond(method, path, answer)
      await waitFor(() => expect(counts()).toEqual([1, 1, 1, 1]))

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
        expect(reads.action).toHaveLength(2)
        expect(reads.receipts).toHaveLength(2)
        expect(reads.activity).toHaveLength(2)
      })
      // Only a change to the configuration redraws the connection graph.
      await settle()
      expect(reads.map).toHaveLength(refetchesMap ? 2 : 1)
      expect(result.current.mutations).toMatchObject({
        loading: false,
        forcing: false,
        error: null
      })
    }
  )

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'put' | 'patch' | 'post',
      string
    ]
  >([
    ['configure', m => m.configure(CONFIG), 'put', ACTION],
    ['setEnabled', m => m.setEnabled(true), 'patch', ACTION],
    ['retryReceipt', m => m.retryReceipt('r1'), 'post', `${RECEIPTS}/r1/retry`],
    ['forceForward', m => m.forceForward(), 'post', `${ACTION}/force`]
  ])(
    "%s rejects with the server's message, exposes it as error, and refetches nothing",
    async (_name, call, method, path) => {
      const { result, counts } = mountAll()
      respondError(method, path, 409, 'An attempt is still in progress')
      await waitFor(() => expect(counts()).toEqual([1, 1, 1, 1]))

      let failure: unknown
      await act(async () => {
        failure = await call(result.current.mutations).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 409,
        message: 'An attempt is still in progress'
      })
      expect(result.current.mutations.error).toBe(failure)
      expect(result.current.mutations).toMatchObject({
        loading: false,
        forcing: false
      })
      expect(result.current.action.data).toEqual({ walletId: 'w1' })
      expect(counts()).toEqual([1, 1, 1, 1])
    }
  )
})
