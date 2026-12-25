import { NextRequest } from 'next/server'
import { nip19 } from 'nostr-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { AuthenticationError } from '@/types/server/errors'

// What these tests protect: the owner-scoped notification API of a remote
// wallet. Only the wallet's owner may read or change its channels (anybody
// else gets the same 404 as a missing wallet), a bad body writes nothing, and
// the responses are an explicit allow-list of columns.

const emit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(),
  authHasPermission: vi.fn()
}))
vi.mock('@/lib/auth/account', () => ({
  requireUserId: vi.fn(),
  resolveAccountId: vi.fn()
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))

import {
  GET as LIST,
  POST as CREATE
} from '@/app/api/remote-wallets/[id]/notifications/route'
import { PATCH as TOGGLE } from '@/app/api/remote-wallets/[id]/notifications/[notificationId]/route'
import { GET as DELIVERIES } from '@/app/api/remote-wallets/[id]/notification-deliveries/route'
import { requireUserId } from '@/lib/auth/account'

const NOW = new Date('2026-06-01T12:00:00.000Z')
const EARLIER = new Date('2026-05-31T08:00:00.000Z')
const WALLET = 'wallet-1'
const OTHER_WALLET = 'wallet-2'
const NWC_SECRET = 'c0ffee'.repeat(10)

type Row = Record<string, unknown> & { id: string; remoteWalletId: string }
/** The RemoteWalletNotification table. */
let notifications: Row[]
/** The RemoteWalletNotificationDelivery table, newest first. */
let journal: ReturnType<typeof delivery>[]

function stored(overrides: Record<string, unknown> = {}): Row {
  const row: Row = {
    id: `notification-${notifications.length + 1}`,
    remoteWalletId: WALLET,
    name: 'Accounting',
    channel: 'WEBHOOK',
    action: 'RECEIVED',
    enabled: true,
    pausedAt: null,
    webhookUrl: 'https://hooks.example/accounting',
    nostrKind: null,
    nostrRecipient: null,
    nostrRelays: null,
    nostrContent: null,
    nip44: false,
    createdAt: EARLIER,
    updatedAt: EARLIER,
    deliveries: [],
    ...overrides
  }
  notifications.push(row)
  return row
}

function delivery(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    notificationId: 'notification-1',
    walletId: WALLET,
    userId: 'user-1',
    eventKey: `event-${id}`,
    action: 'RECEIVED',
    payload: { version: 1, eventKey: `event-${id}` },
    status: 'REJECTED',
    attemptCount: 1,
    lastError: 'Webhook returned HTTP 500',
    nextRetryAt: NOW,
    leaseOwner: 'worker-9',
    leaseExpiresAt: null,
    completedAt: null,
    createdAt: EARLIER,
    updatedAt: NOW,
    notification: {
      id: 'notification-1',
      name: 'Accounting',
      channel: 'WEBHOOK',
      enabled: true
    },
    attempts: [
      {
        id: `attempt-${id}`,
        deliveryId: id,
        attemptNo: 1,
        requestId: 'ab'.repeat(32),
        status: 'REJECTED',
        responseStatus: 500,
        responseBody: 'down',
        nostrEventId: null,
        errorCode: 'http_500',
        errorMessage: 'Webhook returned HTTP 500',
        createdAt: EARLIER,
        resolvedAt: NOW
      }
    ],
    ...overrides
  }
}

/** Prisma's equality filter: every column named in `where` has that value. */
function satisfies(row: Record<string, unknown>, where: Row | object = {}) {
  return Object.entries(where).every(([key, value]) => row[key] === value)
}

function ownedBy(userId: string | null, status = 'ACTIVE') {
  vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
    (userId && {
      id: WALLET,
      userId,
      name: 'Treasury',
      status,
      config: {
        connectionString: `nostr+walletconnect://abc?relay=wss%3A%2F%2Fr&secret=${NWC_SECRET}`
      }
    }) as never
  )
}

const url = (path = '') => `/api/remote-wallets/${WALLET}/notifications${path}`
const rawBody = (path: string, method: string, body: string) =>
  new NextRequest(new URL(path, 'http://localhost:3000'), {
    method,
    body,
    headers: { 'content-type': 'application/json' }
  })

const list = () =>
  LIST(createNextRequest(url()), createParamsPromise({ id: WALLET }))
const create = (body: unknown) =>
  CREATE(
    typeof body === 'string'
      ? rawBody(url(), 'POST', body)
      : createNextRequest(url(), { method: 'POST', body }),
    createParamsPromise({ id: WALLET })
  )
const toggle = (notificationId: string, body: unknown) =>
  TOGGLE(
    typeof body === 'string'
      ? rawBody(url(`/${notificationId}`), 'PATCH', body)
      : createNextRequest(url(`/${notificationId}`), { method: 'PATCH', body }),
    createParamsPromise({ id: WALLET, notificationId })
  )
const deliveries = (query = '') =>
  DELIVERIES(
    createNextRequest(
      `/api/remote-wallets/${WALLET}/notification-deliveries${query}`
    ),
    createParamsPromise({ id: WALLET })
  )

const webhookBody = {
  name: 'Accounting',
  channel: 'WEBHOOK',
  action: 'RECEIVED',
  webhookUrl: 'https://hooks.example/accounting'
}
const nostrBody = {
  name: 'Private audit',
  channel: 'NOSTR',
  action: 'FORWARDED',
  kind: 4,
  pTag: nip19.npubEncode('11'.repeat(32)),
  relays: ['wss://relay.example', 'wss://relay.example', 'wss://other.example']
}

/** Every call a caller could use to read or change a wallet's notifications. */
const everyRoute: Array<[string, () => Promise<Response>]> = [
  ['GET notifications', list],
  ['POST notifications', () => create(webhookBody)],
  ['PATCH notification', () => toggle('notification-1', { enabled: false })],
  ['GET notification-deliveries', () => deliveries()]
]

beforeEach(() => {
  resetPrismaMock()
  emit.mockReset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  notifications = []
  vi.mocked(requireUserId).mockReset().mockResolvedValue('user-1')
  ownedBy('user-1')

  const table = prismaMock.remoteWalletNotification
  vi.mocked(table.findMany).mockImplementation((async (args: {
    where: Record<string, unknown>
  }) => notifications.filter(row => satisfies(row, args.where))) as never)
  vi.mocked(table.create).mockImplementation((async (args: {
    data: Record<string, unknown> & { remoteWalletId: string }
  }) =>
    stored({
      webhookUrl: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...args.data
    })) as never)
  vi.mocked(table.updateMany).mockImplementation((async (args: {
    where: { id: string; remoteWalletId: string }
    data: Record<string, unknown>
  }) => {
    const hit = notifications.filter(
      row =>
        row.id === args.where.id &&
        row.remoteWalletId === args.where.remoteWalletId
    )
    hit.forEach(row => Object.assign(row, args.data))
    return { count: hit.length }
  }) as never)
  journal = [delivery('delivery-1')]
  vi.mocked(
    prismaMock.remoteWalletNotificationDelivery.findMany
  ).mockImplementation((async (args: {
    where: Record<string, unknown>
    take: number
    skip?: number
    cursor?: { id: string }
  }) => {
    const rows = journal.filter(row => satisfies(row, args.where))
    const start = args.cursor
      ? rows.findIndex(row => row.id === args.cursor!.id) + (args.skip ?? 0)
      : 0
    return rows.slice(start, start + args.take)
  }) as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('who may use the notification API', () => {
  it.each(everyRoute)(
    '%s answers 401 to an unauthenticated caller and neither reads nor writes',
    async (_route, call) => {
      const existing = stored()
      vi.mocked(requireUserId).mockRejectedValue(new AuthenticationError())

      const response = await call()

      expect(response.status).toBe(401)
      const text = await response.text()
      expect(text).not.toContain('hooks.example')
      expect(text).not.toContain('event-delivery-1')
      expect(notifications).toEqual([existing])
      expect(existing).toMatchObject({ enabled: true, pausedAt: null })
    }
  )

  it.each(everyRoute)(
    "%s answers 404 for another user's wallet and reveals or changes nothing of it",
    async (_route, call) => {
      const theirs = stored({ name: 'Their private hook' })
      ownedBy('user-2')

      const response = await call()

      expect(response.status).toBe(404)
      const text = await response.text()
      expect(text).not.toContain('Their private hook')
      expect(text).not.toContain('hooks.example')
      expect(text).not.toContain('event-delivery-1')
      expect(notifications).toEqual([theirs])
      expect(theirs).toMatchObject({ enabled: true, pausedAt: null })
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it.each(everyRoute)(
    '%s answers the same 404 for a wallet that does not exist',
    async (_route, call) => {
      ownedBy(null)

      const response = await call()

      expect(response.status).toBe(404)
      expect(notifications).toEqual([])
    }
  )
})

describe('GET /api/remote-wallets/[id]/notifications', () => {
  it('lists the channels of this wallet only', async () => {
    stored()
    stored({ remoteWalletId: OTHER_WALLET, name: 'Other wallet hook' })

    const body = await (await list()).json()

    expect(body.notifications.map((row: { name: string }) => row.name)).toEqual(
      ['Accounting']
    )
  })

  it('returns each channel with its recent deliveries, and only the documented columns', async () => {
    stored({
      pausedAt: NOW,
      enabled: false,
      deliveries: [delivery('delivery-1', { notification: undefined })],
      // Columns a row could grow, or relations a query could pull in.
      webhookSecret: 'whsec_do_not_leak',
      nsec: 'nsec1donotleak',
      remoteWallet: { config: { connectionString: NWC_SECRET } }
    })

    const response = await list()

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({
      notifications: [
        {
          id: 'notification-1',
          name: 'Accounting',
          channel: 'WEBHOOK',
          action: 'RECEIVED',
          enabled: false,
          pausedAt: NOW.toISOString(),
          webhookUrl: 'https://hooks.example/accounting',
          nostrKind: null,
          nostrRecipient: null,
          nostrRelays: [],
          nostrContent: null,
          nip44: false,
          createdAt: EARLIER.toISOString(),
          updatedAt: EARLIER.toISOString(),
          deliveries: [
            {
              id: 'delivery-1',
              notificationId: 'notification-1',
              notification: null,
              eventKey: 'event-delivery-1',
              action: 'RECEIVED',
              payload: { version: 1, eventKey: 'event-delivery-1' },
              status: 'REJECTED',
              attemptCount: 1,
              lastError: 'Webhook returned HTTP 500',
              nextRetryAt: NOW.toISOString(),
              completedAt: null,
              createdAt: EARLIER.toISOString(),
              updatedAt: NOW.toISOString(),
              attempts: [
                {
                  id: 'attempt-delivery-1',
                  attemptNo: 1,
                  requestId: 'ab'.repeat(32),
                  status: 'REJECTED',
                  responseStatus: 500,
                  responseBody: 'down',
                  nostrEventId: null,
                  errorCode: 'http_500',
                  errorMessage: 'Webhook returned HTTP 500',
                  createdAt: EARLIER.toISOString(),
                  resolvedAt: NOW.toISOString()
                }
              ]
            }
          ]
        }
      ]
    })
    const text = JSON.stringify(body)
    expect(text).not.toContain('do_not_leak')
    expect(text).not.toContain('donotleak')
    expect(text).not.toContain(NWC_SECRET)
  })
})

describe('POST /api/remote-wallets/[id]/notifications', () => {
  it('stores an enabled webhook channel on the wallet and answers 201 with the list', async () => {
    const response = await create({ ...webhookBody, name: '  Accounting  ' })

    expect(response.status).toBe(201)
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      remoteWalletId: WALLET,
      name: 'Accounting',
      channel: 'WEBHOOK',
      action: 'RECEIVED',
      enabled: true,
      webhookUrl: 'https://hooks.example/accounting'
    })
    const body = await response.json()
    expect(body.notifications).toEqual([
      expect.objectContaining({
        id: 'notification-1',
        enabled: true,
        webhookUrl: 'https://hooks.example/accounting',
        deliveries: []
      })
    ])
    expect(JSON.stringify(body)).not.toContain(NWC_SECRET)
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'remote-wallet-notifications:updated' })
    )
  })

  it('stores a Nostr channel with the npub as hex, each relay once, and the default template unencrypted', async () => {
    const response = await create(nostrBody)

    expect(response.status).toBe(201)
    expect(notifications[0]).toMatchObject({
      remoteWalletId: WALLET,
      channel: 'NOSTR',
      action: 'FORWARDED',
      enabled: true,
      webhookUrl: null,
      nostrKind: 4,
      nostrRecipient: '11'.repeat(32),
      nostrRelays: ['wss://relay.example', 'wss://other.example'],
      nostrContent: '{{payload}}',
      nip44: false
    })
  })

  it.each([
    [
      'a plain-http webhook URL',
      { ...webhookBody, webhookUrl: 'http://hooks.example/x' }
    ],
    ['a webhook without a URL', { ...webhookBody, webhookUrl: undefined }],
    ['an empty name', { ...webhookBody, name: '   ' }],
    ['an unknown channel', { ...webhookBody, channel: 'EMAIL' }],
    ['an unknown action', { ...webhookBody, action: 'SENT' }],
    ['a Nostr channel without relays', { ...nostrBody, relays: [] }],
    [
      'a relay that is not a websocket URL',
      { ...nostrBody, relays: ['https://relay.example'] }
    ],
    [
      'a p tag that is neither a hex pubkey nor an npub',
      { ...nostrBody, pTag: 'not-a-pubkey' }
    ],
    ['a body that is not JSON', '{"name": '],
    ['a JSON array', []]
  ])('answers 400 and stores nothing for %s', async (_label, body) => {
    const response = await create(body)

    expect(response.status).toBe(400)
    expect(notifications).toEqual([])
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['DISABLED', 'REVOKED'])(
    'answers 400 and stores nothing on a %s wallet',
    async status => {
      ownedBy('user-1', status)

      const response = await create(webhookBody)

      expect(response.status).toBe(400)
      expect(notifications).toEqual([])
    }
  )
})

describe('PATCH /api/remote-wallets/[id]/notifications/[notificationId]', () => {
  it('pauses a channel: disabled with the pause time, and the list shows it', async () => {
    const row = stored()

    const response = await toggle(row.id, { enabled: false })

    expect(response.status).toBe(200)
    expect(row).toMatchObject({ enabled: false, pausedAt: NOW })
    expect((await response.json()).notifications).toEqual([
      expect.objectContaining({
        id: row.id,
        enabled: false,
        pausedAt: NOW.toISOString()
      })
    ])
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('resumes a paused channel and clears the pause time', async () => {
    const row = stored({ enabled: false, pausedAt: EARLIER })

    const response = await toggle(row.id, { enabled: true })

    expect(response.status).toBe(200)
    expect(row).toMatchObject({ enabled: true, pausedAt: null })
  })

  it("answers 404 and leaves it untouched when the notification belongs to another user's wallet", async () => {
    const theirs = stored({ remoteWalletId: OTHER_WALLET })

    const response = await toggle(theirs.id, { enabled: false })

    expect(response.status).toBe(404)
    expect(theirs).toMatchObject({ enabled: true, pausedAt: null })
    expect(await response.text()).not.toContain('hooks.example')
    expect(emit).not.toHaveBeenCalled()
  })

  it('answers 404 for a notification that does not exist', async () => {
    const response = await toggle('missing', { enabled: false })

    expect(response.status).toBe(404)
  })

  it.each([
    ['a non-boolean flag', { enabled: 'no' }],
    ['a missing flag', {}],
    ['a body that is not JSON', 'enabled=false']
  ])(
    'answers 400 and leaves the channel as it was for %s',
    async (_label, body) => {
      const row = stored()

      const response = await toggle(row.id, body)

      expect(response.status).toBe(400)
      expect(row).toMatchObject({ enabled: true, pausedAt: null })
      expect(emit).not.toHaveBeenCalled()
    }
  )
})

describe('GET /api/remote-wallets/[id]/notification-deliveries', () => {
  it('lists the deliveries of this wallet only', async () => {
    journal = [
      delivery('delivery-2', { walletId: OTHER_WALLET }),
      delivery('delivery-1')
    ]

    const body = await (await deliveries()).json()

    expect(body.deliveries.map((item: { id: string }) => item.id)).toEqual([
      'delivery-1'
    ])
  })

  it('returns the delivery journal with every attempt, and only the documented columns', async () => {
    const response = await deliveries()

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.nextCursor).toBeNull()
    expect(body.deliveries).toHaveLength(1)
    // No walletId, userId or lease columns.
    expect(Object.keys(body.deliveries[0]).sort()).toEqual([
      'action',
      'attemptCount',
      'attempts',
      'completedAt',
      'createdAt',
      'eventKey',
      'id',
      'lastError',
      'nextRetryAt',
      'notification',
      'notificationId',
      'payload',
      'status',
      'updatedAt'
    ])
    expect(body.deliveries[0]).toMatchObject({
      id: 'delivery-1',
      status: 'REJECTED',
      lastError: 'Webhook returned HTTP 500',
      notification: { id: 'notification-1', name: 'Accounting' },
      attempts: [{ attemptNo: 1, status: 'REJECTED', responseStatus: 500 }]
    })
    expect(JSON.stringify(body)).not.toContain('worker-9')
  })

  it('returns a full page and the cursor of its last row when there are more deliveries', async () => {
    journal = [
      delivery('delivery-3', { completedAt: NOW, status: 'SUCCEEDED' }),
      delivery('delivery-2'),
      delivery('delivery-1')
    ]

    const body = await (await deliveries('?limit=2')).json()

    expect(body.deliveries.map((item: { id: string }) => item.id)).toEqual([
      'delivery-3',
      'delivery-2'
    ])
    expect(body.nextCursor).toBe('delivery-2')
    expect(body.deliveries[0].completedAt).toBe(NOW.toISOString())
  })

  it('returns the last page without a cursor', async () => {
    journal = [delivery('delivery-2'), delivery('delivery-1')]

    const body = await (await deliveries('?limit=2&cursor=delivery-2')).json()

    expect(body.deliveries.map((item: { id: string }) => item.id)).toEqual([
      'delivery-1'
    ])
    expect(body.nextCursor).toBeNull()
  })

  it.each(['?limit=0', '?limit=101', '?limit=abc', '?limit=1.5', '?cursor='])(
    'answers 400 for the query %s',
    async query => {
      const response = await deliveries(query)

      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain('event-delivery-1')
    }
  )
})
