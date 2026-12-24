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
  useRemoteWalletNotificationDeliveries,
  useRemoteWalletNotificationMutations,
  useRemoteWalletNotifications
} from '@/lib/client/hooks/use-remote-wallet-notifications'

const NOTIFICATIONS = '/api/remote-wallets/w1/notifications'
const DELIVERIES = '/api/remote-wallets/w1/notification-deliveries'
const HOOK = { id: 'n1', name: 'Ops webhook', channel: 'WEBHOOK' }

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('notification reads', () => {
  it('exposes the notifications of a wallet after loading them with the session token', async () => {
    const seen = respond('get', NOTIFICATIONS, { notifications: [HOOK] })

    const { result } = renderHook(() => useRemoteWalletNotifications('w1'))

    expect(result.current.loading).toBe(true)
    await waitFor(() =>
      expect(result.current.data).toEqual({ notifications: [HOOK] })
    )
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      {
        method: 'GET',
        path: NOTIFICATIONS,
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
    'exposes an error and no notifications when the server answers %i',
    async (status, message) => {
      respondError('get', NOTIFICATIONS, status)

      const { result } = renderHook(() => useRemoteWalletNotifications('w1'))

      await waitFor(() =>
        expect(result.current.error).toMatchObject({ status, message })
      )
      expect(result.current.data).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it('exposes an error and no notifications when the network fails', async () => {
    respondNetworkFailure('get', NOTIFICATIONS)

    const { result } = renderHook(() => useRemoteWalletNotifications('w1'))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error).not.toBeInstanceOf(ApiClientError)
    expect(result.current.data).toBeNull()
  })

  it('sends the delivery cursor and page size as query parameters', async () => {
    const page = { deliveries: [{ id: 'd1' }], nextCursor: 'c2' }
    const seen = respond('get', DELIVERIES, page)

    const { result } = renderHook(() =>
      useRemoteWalletNotificationDeliveries('w1', { cursor: 'c1', limit: 20 })
    )

    await waitFor(() => expect(result.current.data).toEqual(page))
    expect(seen.map(r => r.path)).toEqual([`${DELIVERIES}?cursor=c1&limit=20`])
  })

  it('requests the first delivery page without a query string, and nothing without a wallet', async () => {
    const seen = respond('get', DELIVERIES, {
      deliveries: [],
      nextCursor: null
    })

    const { result } = renderHook(() => ({
      first: useRemoteWalletNotificationDeliveries('w1'),
      noWalletList: useRemoteWalletNotifications(null),
      noWalletDeliveries: useRemoteWalletNotificationDeliveries(null)
    }))

    await waitFor(() => expect(result.current.first.data).not.toBeNull())
    expect(seen.map(r => r.path)).toEqual([DELIVERIES])
    expect(result.current.noWalletList).toMatchObject({
      data: null,
      loading: false
    })
    expect(result.current.noWalletDeliveries).toMatchObject({
      data: null,
      loading: false
    })
  })
})

describe('useRemoteWalletNotificationMutations', () => {
  type Mutations = ReturnType<typeof useRemoteWalletNotificationMutations>
  const WEBHOOK = {
    name: 'Ops webhook',
    channel: 'WEBHOOK' as const,
    action: 'RECEIVED' as const,
    webhookUrl: 'https://ops.test/hook'
  }

  function mountAll() {
    const reads = {
      notifications: respond('get', NOTIFICATIONS, { notifications: [HOOK] }),
      deliveries: respond('get', DELIVERIES, {
        deliveries: [],
        nextCursor: null
      })
    }
    const hook = renderHook(() => ({
      notifications: useRemoteWalletNotifications('w1'),
      deliveries: useRemoteWalletNotificationDeliveries('w1', { limit: 20 }),
      mutations: useRemoteWalletNotificationMutations('w1')
    }))
    const counts = () => Object.values(reads).map(seen => seen.length)
    return { ...hook, counts }
  }

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'patch',
      string,
      unknown
    ]
  >([
    [
      'create posts the new webhook notification',
      m => m.create(WEBHOOK),
      'post',
      NOTIFICATIONS,
      WEBHOOK
    ],
    [
      'setEnabled patches the enabled flag of one notification',
      m => m.setEnabled('n1', false),
      'patch',
      `${NOTIFICATIONS}/n1`,
      { enabled: false }
    ],
    [
      'retry posts to the retry endpoint of one delivery',
      m => m.retry('d1'),
      'post',
      `${DELIVERIES}/d1/retry`,
      {}
    ]
  ])(
    '%s, returns the answer, and the notifications and deliveries refetch',
    async (_name, call, method, path, body) => {
      const answer = { notifications: [HOOK] }
      const { result, counts } = mountAll()
      const writes = respond(method, path, answer)
      await waitFor(() => expect(counts()).toEqual([1, 1]))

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
      await waitFor(() => expect(counts()).toEqual([2, 2]))
      expect(result.current.mutations).toMatchObject({
        loading: false,
        error: null
      })
    }
  )

  it.each<
    [string, (m: Mutations) => Promise<unknown>, 'post' | 'patch', string]
  >([
    ['create', m => m.create(WEBHOOK), 'post', NOTIFICATIONS],
    [
      'setEnabled',
      m => m.setEnabled('n1', true),
      'patch',
      `${NOTIFICATIONS}/n1`
    ],
    ['retry', m => m.retry('d1'), 'post', `${DELIVERIES}/d1/retry`]
  ])(
    "%s rejects with the server's message, exposes it as error, and the lists stay as they were",
    async (_name, call, method, path) => {
      const { result, counts } = mountAll()
      respondError(method, path, 400, 'Webhook URL must be https')
      await waitFor(() => expect(counts()).toEqual([1, 1]))

      let failure: unknown
      await act(async () => {
        failure = await call(result.current.mutations).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 400,
        message: 'Webhook URL must be https'
      })
      expect(result.current.mutations.error).toBe(failure)
      expect(result.current.mutations.loading).toBe(false)
      expect(result.current.notifications.data).toEqual({
        notifications: [HOOK]
      })
      expect(counts()).toEqual([1, 1])
    }
  )
})
