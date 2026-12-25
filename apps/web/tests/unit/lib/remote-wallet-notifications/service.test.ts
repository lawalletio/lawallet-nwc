import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// What these tests protect: the notification journal. One delivery per event
// and channel however often the event is replayed, a payload that carries no
// payment or wallet secrets, and a manual retry that cannot double-send.

const emit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))

import {
  enqueueForwardedReceiptNotifications,
  enqueueRemoteWalletNotificationEvent,
  retryRemoteWalletNotificationDelivery
} from '@/lib/remote-wallet-notifications/service'

const NOW = new Date('2026-06-01T12:00:00.000Z')
const NWC_SECRET = 'c0ffee'.repeat(10)
const wallet = {
  id: 'wallet-1',
  userId: 'user-1',
  name: 'Treasury',
  type: 'NWC',
  status: 'ACTIVE',
  config: {
    mode: 'SEND_RECEIVE',
    connectionString: `nostr+walletconnect://abc?relay=wss%3A%2F%2Fr&secret=${NWC_SECRET}`
  }
}

type Journaled = {
  id: string
  notificationId: string
  walletId: string
  userId: string
  eventKey: string
  action: string
  payload: unknown
  status: string
}
/** The delivery journal, with its unique (notificationId, eventKey) key. */
let journal: Journaled[]

function channels(...ids: string[]) {
  vi.mocked(prismaMock.remoteWalletNotification.findMany).mockResolvedValue(
    ids.map(id => ({ id })) as never
  )
}

beforeEach(() => {
  resetPrismaMock()
  emit.mockReset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  journal = []
  vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
    wallet as never
  )
  vi.mocked(
    prismaMock.remoteWalletNotificationDelivery.createMany
  ).mockImplementation((async (args: {
    data: Array<Omit<Journaled, 'id' | 'status'>>
    skipDuplicates?: boolean
  }) => {
    let count = 0
    for (const row of args.data) {
      const duplicate = journal.some(
        entry =>
          entry.notificationId === row.notificationId &&
          entry.eventKey === row.eventKey
      )
      if (duplicate && !args.skipDuplicates) {
        throw new Error('Unique constraint failed: notificationId, eventKey')
      }
      if (duplicate) continue
      journal.push({
        id: `delivery-${journal.length + 1}`,
        status: 'READY',
        ...row
      })
      count++
    }
    return { count }
  }) as never)
  vi.mocked(
    prismaMock.remoteWalletNotificationDelivery.findMany
  ).mockImplementation((async (args: {
    where: {
      notificationId: { in: string[] }
      eventKey: string
      status: { in: string[] }
    }
  }) =>
    journal
      .filter(
        entry =>
          args.where.notificationId.in.includes(entry.notificationId) &&
          entry.eventKey === args.where.eventKey &&
          args.where.status.in.includes(entry.status)
      )
      .map(entry => ({ id: entry.id }))) as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('enqueueRemoteWalletNotificationEvent', () => {
  const event = {
    walletId: 'wallet-1',
    action: 'RECEIVED' as const,
    eventKey: 'listener:event:1',
    payload: { paymentHash: 'aa'.repeat(32), amountMsats: BigInt(21_000) }
  }

  it('records one delivery per channel when the listener replays the same event', async () => {
    channels('notification-1', 'notification-2')

    const first = await enqueueRemoteWalletNotificationEvent(event)
    const replay = await enqueueRemoteWalletNotificationEvent(event)

    expect(journal.map(entry => entry.notificationId)).toEqual([
      'notification-1',
      'notification-2'
    ])
    expect(first).toEqual(['delivery-1', 'delivery-2'])
    // The replay points at the same two rows; the worker's lease sends once.
    expect(replay).toEqual(first)
  })

  it('records a separate delivery for a different event on the same channel, and hands back only that one', async () => {
    channels('notification-1')

    await enqueueRemoteWalletNotificationEvent(event)
    const second = await enqueueRemoteWalletNotificationEvent({
      ...event,
      eventKey: 'listener:event:2'
    })

    expect(second).toEqual(['delivery-2'])

    expect(journal.map(entry => entry.eventKey)).toEqual([
      'listener:event:1',
      'listener:event:2'
    ])
  })

  it('hands nothing back to dispatch, and refreshes no client, when a replayed event was already delivered', async () => {
    channels('notification-1')
    await enqueueRemoteWalletNotificationEvent(event)
    journal[0].status = 'SUCCEEDED'
    emit.mockClear()

    await expect(enqueueRemoteWalletNotificationEvent(event)).resolves.toEqual(
      []
    )

    expect(journal).toHaveLength(1)
    expect(emit).not.toHaveBeenCalled()
  })

  it('journals a versioned payload naming the wallet, with msat amounts as strings and no connection secret', async () => {
    channels('notification-1')

    await enqueueRemoteWalletNotificationEvent(event)

    expect(journal).toEqual([
      {
        id: 'delivery-1',
        status: 'READY',
        notificationId: 'notification-1',
        walletId: 'wallet-1',
        userId: 'user-1',
        eventKey: 'listener:event:1',
        action: 'RECEIVED',
        payload: {
          version: 1,
          action: 'RECEIVED',
          wallet: { id: 'wallet-1', name: 'Treasury', userId: 'user-1' },
          eventKey: 'listener:event:1',
          data: { paymentHash: 'aa'.repeat(32), amountMsats: '21000' }
        }
      }
    ])
    expect(JSON.stringify(journal)).not.toContain(NWC_SECRET)
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'remote-wallet-notifications:updated' })
    )
  })

  it('journals nothing for a wallet that no longer exists', async () => {
    channels('notification-1')
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)

    await expect(enqueueRemoteWalletNotificationEvent(event)).resolves.toEqual(
      []
    )
    expect(journal).toEqual([])
  })
})

describe('enqueueForwardedReceiptNotifications', () => {
  const PREIMAGE = 'be'.repeat(32)
  const BOLT11 = 'lnbc210n1destinationinvoice'
  const receipt = {
    id: 'receipt-1',
    walletId: 'wallet-1',
    eventKey: 'listener:event:1',
    status: 'COMPLETED',
    sourcePaymentHash: 'aa'.repeat(32),
    grossAmountMsats: BigInt(21_000),
    retainedFeeMsats: BigInt(105),
    targetAmountMsats: BigInt(20_895),
    forwardedAmountMsats: BigInt(20_000),
    routingFeeMsats: BigInt(895),
    shortfallMsats: BigInt(0),
    configRevision: 3,
    sourceSettledAt: NOW,
    completedAt: NOW,
    // Internal columns that must stay out of the outbound payload.
    leaseOwner: 'worker-9',
    legs: [
      {
        id: 'leg-1',
        position: 0,
        destination: 'alice@example.com',
        allocationBps: 10_000,
        requestedAmountMsats: BigInt(20_895),
        forwardedAmountMsats: BigInt(20_000),
        routingFeeMsats: BigInt(895),
        residual: false,
        status: 'SUCCEEDED',
        completedAt: NOW,
        attempts: [
          { requestId: 'f0'.repeat(32), bolt11: BOLT11, preimage: PREIMAGE }
        ]
      }
    ]
  }

  it.each([
    ['does not exist', null],
    ['is still forwarding', { ...receipt, status: 'FORWARDING' }],
    ['is only partially forwarded', { ...receipt, status: 'PARTIAL' }]
  ])('announces nothing for a receipt that %s', async (_label, row) => {
    channels('notification-1')
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(row as never)

    await expect(
      enqueueForwardedReceiptNotifications('receipt-1')
    ).resolves.toEqual([])
    expect(journal).toEqual([])
  })

  it('announces a completed forward once, without invoices, preimages or internal ids', async () => {
    channels('notification-1')
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(receipt as never)

    await expect(
      enqueueForwardedReceiptNotifications('receipt-1')
    ).resolves.toEqual(['delivery-1'])
    await enqueueForwardedReceiptNotifications('receipt-1')

    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({
      action: 'FORWARDED',
      eventKey: 'forwarded:receipt-1',
      walletId: 'wallet-1'
    })
    expect((journal[0].payload as { data: unknown }).data).toEqual({
      id: 'receipt-1',
      eventKey: 'listener:event:1',
      status: 'COMPLETED',
      sourcePaymentHash: 'aa'.repeat(32),
      grossAmountMsats: '21000',
      retainedFeeMsats: '105',
      targetAmountMsats: '20895',
      forwardedAmountMsats: '20000',
      routingFeeMsats: '895',
      shortfallMsats: '0',
      configRevision: 3,
      sourceSettledAt: NOW.toISOString(),
      completedAt: NOW.toISOString(),
      legs: [
        {
          position: 0,
          destination: 'alice@example.com',
          allocationBps: 10_000,
          requestedAmountMsats: '20895',
          forwardedAmountMsats: '20000',
          routingFeeMsats: '895',
          residual: false,
          status: 'SUCCEEDED',
          completedAt: NOW.toISOString()
        }
      ]
    })
    const sent = JSON.stringify(journal)
    expect(sent).not.toContain(PREIMAGE)
    expect(sent).not.toContain(BOLT11)
    expect(sent).not.toContain('f0'.repeat(32))
    expect(sent).not.toContain('worker-9')
  })
})

describe('retryRemoteWalletNotificationDelivery', () => {
  /** The only delivery in the table; found only by a `where` it satisfies. */
  function stored(overrides: Record<string, unknown> = {}) {
    const row: Record<string, unknown> = {
      id: 'delivery-1',
      walletId: 'wallet-1',
      status: 'REJECTED',
      leaseExpiresAt: null,
      notification: { channel: 'WEBHOOK', enabled: true },
      attempts: [{ status: 'REJECTED' }],
      ...overrides
    }
    vi.mocked(
      prismaMock.remoteWalletNotificationDelivery.findFirst
    ).mockImplementation((async (args: { where: Record<string, unknown> }) =>
      Object.entries(args.where).every(([key, value]) => row[key] === value)
        ? row
        : null) as never)
  }
  const retry = (userId = 'user-1') =>
    retryRemoteWalletNotificationDelivery('wallet-1', 'delivery-1', userId)
  const written = () =>
    vi.mocked(prismaMock.remoteWalletNotificationDelivery.update).mock.calls

  it.each([
    ['was refused', { status: 'REJECTED' }],
    ['ran out of automatic attempts', { status: 'EXPIRED' }],
    [
      'was left PENDING by a worker whose lease ran out',
      { status: 'PENDING', leaseExpiresAt: new Date(NOW.getTime() - 1000) }
    ],
    ['was never attempted', { status: 'READY', attempts: [] }]
  ])(
    'makes a delivery that %s due right now and frees its lease',
    async (_label, state) => {
      stored(state)

      await expect(retry()).resolves.toEqual({ accepted: true })

      expect(written()).toHaveLength(1)
      expect(written()[0][0].data).toMatchObject({
        status: 'REJECTED',
        nextRetryAt: NOW,
        leaseOwner: null,
        leaseExpiresAt: null
      })
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'remote-wallet-notifications:updated' })
      )
    }
  )

  it.each([
    [
      'its notification is paused',
      { notification: { channel: 'WEBHOOK', enabled: false } },
      'Resume this notification before retrying'
    ],
    [
      'it was already delivered',
      { status: 'SUCCEEDED' },
      'This notification was already delivered'
    ],
    [
      'a worker is delivering it right now',
      { status: 'PENDING', leaseExpiresAt: new Date(NOW.getTime() + 60_000) },
      'This notification is already being delivered'
    ],
    [
      'its last webhook attempt has an unknown outcome',
      { status: 'REJECTED', attempts: [{ status: 'UNKNOWN' }] },
      'Webhook outcome is unknown; retrying could send the event twice'
    ]
  ])(
    'refuses with 409 and changes nothing when %s',
    async (_label, state, message) => {
      stored(state)

      await expect(retry()).rejects.toMatchObject({ statusCode: 409, message })

      expect(written()).toEqual([])
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it('answers 404 and changes nothing for a delivery that is not on this wallet', async () => {
    stored({ walletId: 'wallet-2' })

    await expect(retry()).rejects.toMatchObject({ statusCode: 404 })
    expect(written()).toEqual([])
  })

  it("answers 404 and changes nothing for a delivery on somebody else's wallet", async () => {
    stored()

    await expect(retry('user-2')).rejects.toMatchObject({
      statusCode: 404,
      message: 'Wallet not found'
    })
    expect(written()).toEqual([])
  })
})
