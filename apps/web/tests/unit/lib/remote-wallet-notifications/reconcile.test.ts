import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// What these tests protect: the delivery worker. A notification goes out once
// per event and channel, a refused one is retried on the ten-minute wake-up
// and dropped after 8 sends, an uncertain webhook is never sent twice, and one
// broken channel does not hold the others back.

const { postNotificationWebhook, publishNotificationNostrEvent, emit } =
  vi.hoisted(() => ({
    postNotificationWebhook: vi.fn(),
    publishNotificationNostrEvent: vi.fn(),
    emit: vi.fn()
  }))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/remote-wallet-notifications/webhook', () => ({
  postNotificationWebhook
}))
vi.mock('@/lib/remote-wallet-notifications/nostr', () => ({
  publishNotificationNostrEvent
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))

import { logger } from '@/lib/logger'
import { reconcileRemoteWalletNotifications } from '@/lib/remote-wallet-notifications/reconcile'
import { retryRemoteWalletNotificationDelivery } from '@/lib/remote-wallet-notifications/service'

const NOW = new Date('2026-06-01T12:00:00.000Z')
const TEN_MINUTES = 10 * 60 * 1000
const WORKER = 'worker-1'

type Attempt = Record<string, unknown> & {
  id: string
  deliveryId: string
  attemptNo: number
  requestId: string
  status: string
}
type Delivery = Record<string, unknown> & {
  id: string
  status: string
  attemptCount: number
  nextRetryAt: Date
  leaseOwner: string | null
  leaseExpiresAt: Date | null
  notification: Record<string, unknown> & { enabled: boolean }
}

/** The journal the worker reads and writes. */
let deliveries: Map<string, Delivery>
let attempts: Attempt[]

function seed(
  id: string,
  channel: 'WEBHOOK' | 'NOSTR' = 'WEBHOOK',
  overrides: Partial<Delivery> = {}
): Delivery {
  const row: Delivery = {
    id,
    walletId: 'wallet-1',
    notificationId: `notification-${id}`,
    eventKey: `event-${id}`,
    action: 'RECEIVED',
    payload: { version: 1, eventKey: `event-${id}` },
    status: 'READY',
    attemptCount: 0,
    lastError: null,
    nextRetryAt: NOW,
    leaseOwner: null,
    leaseExpiresAt: null,
    completedAt: null,
    createdAt: NOW,
    notification: {
      id: `notification-${id}`,
      enabled: true,
      channel,
      webhookUrl: channel === 'WEBHOOK' ? `https://hooks.example/${id}` : null,
      nostrKind: channel === 'NOSTR' ? 4 : null,
      nostrRecipient: channel === 'NOSTR' ? '11'.repeat(32) : null,
      nostrRelays: channel === 'NOSTR' ? ['wss://relay.example'] : null,
      nostrContent: channel === 'NOSTR' ? 'paid {{amountMsats}}' : null,
      nip44: channel === 'NOSTR'
    },
    ...overrides
  }
  deliveries.set(id, row)
  return row
}

/**
 * Stands in for the SQL claim, which needs a database and is not exercised
 * here: due READY/REJECTED/PENDING deliveries of enabled notifications whose
 * lease is free are leased to the worker.
 */
function claimDue(): Array<{ id: string }> {
  const now = new Date()
  const due = [...deliveries.values()].filter(
    row =>
      row.notification.enabled &&
      ['READY', 'REJECTED', 'PENDING'].includes(row.status) &&
      row.nextRetryAt <= now &&
      (!row.leaseExpiresAt || row.leaseExpiresAt < now)
  )
  return due.map(row => lease(row.id))
}

/** Lease a delivery whatever its state, as a claim that raced a change. */
function lease(id: string, owner = WORKER): { id: string } {
  const row = deliveries.get(id)
  if (row) {
    row.status = 'PENDING'
    row.leaseOwner = owner
    row.leaseExpiresAt = new Date(Date.now() + 5 * 60 * 1000)
  }
  return { id }
}

function claims(...ids: string[]) {
  vi.mocked(prismaMock.$queryRaw).mockResolvedValueOnce(
    ids.map(id => lease(id))
  )
}

function write(row: Delivery, data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    const increment = (value as { increment?: number } | null)?.increment
    row[key] =
      typeof increment === 'number' ? (row[key] as number) + increment : value
  }
}

const reconcile = () => reconcileRemoteWalletNotifications({ workerId: WORKER })

beforeEach(() => {
  resetPrismaMock()
  postNotificationWebhook.mockReset()
  publishNotificationNostrEvent.mockReset()
  emit.mockReset()
  vi.mocked(logger.error).mockReset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  deliveries = new Map()
  attempts = []

  const delivery = prismaMock.remoteWalletNotificationDelivery
  const attempt = prismaMock.remoteWalletNotificationAttempt
  vi.mocked(prismaMock.$queryRaw).mockImplementation((async () =>
    claimDue()) as never)
  vi.mocked(delivery.findUnique).mockImplementation((async (args: {
    where: { id: string }
  }) => {
    const row = deliveries.get(args.where.id)
    if (!row) return null
    const latest = attempts.filter(item => item.deliveryId === row.id).at(-1)
    return { ...row, attempts: latest ? [{ ...latest }] : [] }
  }) as never)
  vi.mocked(delivery.findFirst).mockImplementation((async (args: {
    where: { id: string; leaseOwner: string }
  }) => {
    const row = deliveries.get(args.where.id)
    return row && row.leaseOwner === args.where.leaseOwner ? { ...row } : null
  }) as never)
  vi.mocked(delivery.update).mockImplementation((async (args: {
    where: { id: string }
    data: Record<string, unknown>
  }) => {
    const row = deliveries.get(args.where.id)!
    write(row, args.data)
    return row
  }) as never)
  vi.mocked(delivery.updateMany).mockImplementation((async (args: {
    where: { id: string; leaseOwner: string }
    data: Record<string, unknown>
  }) => {
    const row = deliveries.get(args.where.id)
    if (!row || row.leaseOwner !== args.where.leaseOwner) return { count: 0 }
    write(row, args.data)
    return { count: 1 }
  }) as never)
  vi.mocked(attempt.create).mockImplementation((async (args: {
    data: Pick<Attempt, 'deliveryId' | 'attemptNo' | 'requestId'>
  }) => {
    if (attempts.some(item => item.requestId === args.data.requestId)) {
      throw new Error('Unique constraint failed on requestId')
    }
    const created = {
      id: `attempt-${attempts.length + 1}`,
      status: 'PENDING',
      ...args.data
    }
    attempts.push(created)
    return created
  }) as never)
  vi.mocked(attempt.update).mockImplementation((async (args: {
    where: { id: string }
    data: Record<string, unknown>
  }) =>
    Object.assign(
      attempts.find(item => item.id === args.where.id)!,
      args.data
    )) as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a due delivery is sent once', () => {
  it('posts the webhook once, records the answer, and has nothing left to send on the next pass', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValue({ status: 200, body: 'ok' })

    await expect(reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      failed: 0
    })
    await expect(reconcile()).resolves.toEqual({
      claimed: 0,
      succeeded: 0,
      failed: 0
    })

    expect(postNotificationWebhook).toHaveBeenCalledTimes(1)
    expect(postNotificationWebhook).toHaveBeenCalledWith({
      url: 'https://hooks.example/d1',
      requestId: expect.stringMatching(/^[0-9a-f]{64}$/),
      eventKey: 'event-d1',
      body: JSON.stringify(row.payload)
    })
    expect(row).toMatchObject({
      status: 'SUCCEEDED',
      attemptCount: 1,
      completedAt: NOW,
      lastError: null,
      leaseOwner: null,
      leaseExpiresAt: null
    })
    expect(attempts).toEqual([
      expect.objectContaining({
        deliveryId: 'd1',
        attemptNo: 1,
        status: 'SUCCEEDED',
        responseStatus: 200,
        responseBody: 'ok',
        resolvedAt: NOW
      })
    ])
    // Open wallet pages refresh their delivery list.
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'remote-wallet-notifications:updated' })
    )
  })

  it('publishes a Nostr notification once and stores the event id', async () => {
    const row = seed('d1', 'NOSTR')
    publishNotificationNostrEvent.mockResolvedValue({
      eventId: 'ee'.repeat(32)
    })

    await expect(reconcile()).resolves.toMatchObject({ succeeded: 1 })

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(publishNotificationNostrEvent).toHaveBeenCalledTimes(1)
    expect(publishNotificationNostrEvent).toHaveBeenCalledWith({
      deliveryId: 'd1',
      createdAt: NOW,
      kind: 4,
      recipient: '11'.repeat(32),
      relays: ['wss://relay.example'],
      contentTemplate: 'paid {{amountMsats}}',
      encrypt: true,
      payload: row.payload
    })
    expect(row.status).toBe('SUCCEEDED')
    expect(attempts[0]).toMatchObject({
      status: 'SUCCEEDED',
      nostrEventId: 'ee'.repeat(32),
      responseStatus: null
    })
  })

  it('publishes only to relay URLs that are strings and defaults the content to the whole payload', async () => {
    const row = seed('d1', 'NOSTR')
    row.notification.nostrRelays = ['wss://relay.example', 42, null]
    row.notification.nostrContent = null
    publishNotificationNostrEvent.mockResolvedValue({
      eventId: 'ee'.repeat(32)
    })

    await reconcile()

    expect(publishNotificationNostrEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        relays: ['wss://relay.example'],
        contentTemplate: '{{payload}}'
      })
    )
  })

  it('sends each attempt of a delivery under its own idempotency key, stable across workers', async () => {
    const keys = async () => {
      deliveries = new Map()
      attempts = []
      postNotificationWebhook.mockReset()
      postNotificationWebhook.mockResolvedValue({ status: 500, body: '' })
      vi.setSystemTime(NOW)
      seed('d1')
      seed('d2')
      await reconcile()
      vi.setSystemTime(NOW.getTime() + TEN_MINUTES)
      await reconcile()
      return postNotificationWebhook.mock.calls.map(
        ([request]) => `${request.eventKey}:${request.requestId}`
      )
    }

    const first = await keys()
    const second = await keys()

    // Two deliveries, two attempts each: four distinct keys...
    expect(new Set(first).size).toBe(4)
    // ...and the very same ones when the same attempts are made again.
    expect(second).toEqual(first)
  })

  it('stores at most 32 KiB of a webhook answer', async () => {
    seed('d1')
    postNotificationWebhook.mockResolvedValue({
      status: 200,
      body: 'x'.repeat(40_000)
    })

    await reconcile()

    expect(attempts[0].responseBody).toHaveLength(32_768)
  })
})

describe('retry policy', () => {
  it('retries a webhook that answered non-2xx ten minutes later, not before', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValue({ status: 503, body: 'busy' })

    await expect(reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      failed: 1
    })

    expect(row).toMatchObject({
      status: 'REJECTED',
      lastError: 'Webhook returned HTTP 503',
      nextRetryAt: new Date(NOW.getTime() + TEN_MINUTES),
      completedAt: null,
      leaseOwner: null,
      leaseExpiresAt: null
    })
    expect(attempts[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'http_503',
      responseStatus: 503,
      responseBody: 'busy',
      resolvedAt: NOW
    })

    vi.setSystemTime(NOW.getTime() + TEN_MINUTES - 1000)
    await reconcile()
    expect(postNotificationWebhook).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW.getTime() + TEN_MINUTES)
    postNotificationWebhook.mockResolvedValue({ status: 204, body: '' })
    await expect(reconcile()).resolves.toMatchObject({ succeeded: 1 })
    expect(postNotificationWebhook).toHaveBeenCalledTimes(2)
    expect(row).toMatchObject({ status: 'SUCCEEDED', attemptCount: 2 })
  })

  it('gives up after 8 sends and marks the delivery EXPIRED', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValue({ status: 500, body: '' })

    for (let pass = 0; pass < 12; pass++) {
      vi.setSystemTime(NOW.getTime() + pass * TEN_MINUTES)
      await reconcile()
    }

    expect(postNotificationWebhook).toHaveBeenCalledTimes(8)
    expect(attempts).toHaveLength(8)
    expect(row).toMatchObject({
      status: 'EXPIRED',
      attemptCount: 8,
      lastError: 'Delivery stopped after 8 attempts',
      completedAt: null,
      leaseOwner: null,
      leaseExpiresAt: null
    })
  })

  it('retries a failed Nostr publish, which republishes the same signed event', async () => {
    const row = seed('d1', 'NOSTR')
    publishNotificationNostrEvent.mockRejectedValue(new Error('relay closed'))

    await expect(reconcile()).resolves.toMatchObject({ failed: 1 })

    expect(row).toMatchObject({
      status: 'REJECTED',
      lastError: 'relay closed',
      nextRetryAt: new Date(NOW.getTime() + TEN_MINUTES),
      leaseOwner: null
    })
    expect(attempts[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'delivery_failed',
      errorMessage: 'relay closed'
    })
  })

  it.each([
    'Webhook URL must use HTTPS',
    'Webhook URL must not contain credentials',
    'Webhook host resolves to a private network'
  ])(
    'retries a webhook refused before any byte was sent (%s)',
    async message => {
      const row = seed('d1')
      postNotificationWebhook.mockRejectedValue(new Error(message))

      await reconcile()

      expect(row).toMatchObject({
        status: 'REJECTED',
        lastError: message,
        nextRetryAt: new Date(NOW.getTime() + TEN_MINUTES)
      })
    }
  )
})

describe('an uncertain webhook is never sent twice', () => {
  it('parks a webhook as UNKNOWN when the previous attempt never resolved (worker died mid-request)', async () => {
    const row = seed('d1', 'WEBHOOK', { attemptCount: 1 })
    attempts.push({
      id: 'attempt-1',
      deliveryId: 'd1',
      attemptNo: 1,
      requestId: 'aa'.repeat(32),
      status: 'PENDING'
    })

    await expect(reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      failed: 1
    })

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(attempts).toEqual([
      expect.objectContaining({
        status: 'UNKNOWN',
        errorCode: 'worker_interrupted',
        resolvedAt: NOW
      })
    ])
    expect(row).toMatchObject({
      status: 'UNKNOWN',
      attemptCount: 1,
      leaseOwner: null,
      leaseExpiresAt: null
    })

    vi.setSystemTime(NOW.getTime() + 24 * 60 * 60 * 1000)
    await reconcile()
    expect(postNotificationWebhook).not.toHaveBeenCalled()
  })

  it('parks a webhook as UNKNOWN, without another send, when it was accepted but could not be recorded', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValue({ status: 200, body: 'ok' })
    // The transaction recording the success fails: neither row is written.
    const down = new Error('database unavailable')
    vi.mocked(
      prismaMock.remoteWalletNotificationAttempt.update
    ).mockRejectedValueOnce(down)
    vi.mocked(
      prismaMock.remoteWalletNotificationDelivery.updateMany
    ).mockRejectedValueOnce(down)

    await expect(reconcile()).resolves.toMatchObject({ failed: 1 })
    vi.setSystemTime(NOW.getTime() + TEN_MINUTES)
    await reconcile()

    expect(postNotificationWebhook).toHaveBeenCalledTimes(1)
    expect(row.status).toBe('UNKNOWN')
    expect(attempts[0]).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'transport_unknown'
    })
  })
})

describe('nothing is sent', () => {
  it('for a notification that was paused after its delivery was claimed', async () => {
    const row = seed('d1')
    row.notification.enabled = false
    claims('d1')

    await expect(reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      failed: 1
    })

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(attempts).toEqual([])
    expect(row.attemptCount).toBe(0)
  })

  it('for a paused notification, however many passes run', async () => {
    const row = seed('d1')
    row.notification.enabled = false

    await reconcile()
    vi.setSystemTime(NOW.getTime() + TEN_MINUTES)
    await reconcile()

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(row.status).toBe('READY')
  })

  it('for a delivery that was deleted along with its notification', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValueOnce([{ id: 'gone' }])

    await expect(reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      failed: 1
    })

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(publishNotificationNostrEvent).not.toHaveBeenCalled()
    expect(attempts).toEqual([])
  })

  it('by a worker that does not hold the lease', async () => {
    const row = seed('d1')
    lease('d1', 'worker-2')
    vi.mocked(prismaMock.$queryRaw).mockResolvedValueOnce([{ id: 'd1' }])

    // No workerId: every pass gets its own.
    await expect(reconcileRemoteWalletNotifications()).resolves.toMatchObject({
      succeeded: 0
    })

    expect(postNotificationWebhook).not.toHaveBeenCalled()
    expect(attempts).toEqual([])
    expect(row).toMatchObject({ status: 'PENDING', leaseOwner: 'worker-2' })
  })

  it.each([
    ['lost its lease', null],
    ['saw another attempt start', { id: 'd1', attemptCount: 1 }]
  ])(
    'by a worker that %s between reading the delivery and starting the attempt',
    async (_label, current) => {
      seed('d1')
      vi.mocked(
        prismaMock.remoteWalletNotificationDelivery.findFirst
      ).mockResolvedValueOnce(current as never)

      await expect(reconcile()).resolves.toMatchObject({ succeeded: 0 })

      expect(postNotificationWebhook).not.toHaveBeenCalled()
      expect(attempts).toEqual([])
    }
  )
})

describe('one channel failing does not stop the others', () => {
  it('delivers the Nostr and the second webhook notification when the first webhook is refused', async () => {
    const refused = seed('d1')
    const nostr = seed('d2', 'NOSTR')
    const webhook = seed('d3')
    postNotificationWebhook.mockImplementation(
      async (request: { url: string }) =>
        request.url.endsWith('/d1')
          ? { status: 500, body: 'down' }
          : { status: 200, body: 'ok' }
    )
    publishNotificationNostrEvent.mockResolvedValue({
      eventId: 'ee'.repeat(32)
    })

    await expect(reconcile()).resolves.toEqual({
      claimed: 3,
      succeeded: 2,
      failed: 1
    })

    expect(refused.status).toBe('REJECTED')
    expect(nostr.status).toBe('SUCCEEDED')
    expect(webhook.status).toBe('SUCCEEDED')
  })

  it('delivers the rest when one webhook connection breaks mid-request, and leaves that one UNKNOWN', async () => {
    const broken = seed('d1')
    const nostr = seed('d2', 'NOSTR')
    postNotificationWebhook.mockRejectedValue(new Error('socket hang up'))
    publishNotificationNostrEvent.mockResolvedValue({
      eventId: 'ee'.repeat(32)
    })

    await expect(reconcile()).resolves.toEqual({
      claimed: 2,
      succeeded: 1,
      failed: 1
    })

    expect(broken.status).toBe('UNKNOWN')
    expect(nostr.status).toBe('SUCCEEDED')
  })

  it('releases a delivery that crashed before sending for the next wake-up and still delivers the rest', async () => {
    const crashed = seed('d1')
    const delivered = seed('d2')
    postNotificationWebhook.mockResolvedValue({ status: 200, body: 'ok' })
    vi.mocked(
      prismaMock.remoteWalletNotificationAttempt.create
    ).mockRejectedValueOnce(new Error('database unavailable'))

    await expect(reconcile()).resolves.toEqual({
      claimed: 2,
      succeeded: 1,
      failed: 1
    })

    expect(postNotificationWebhook).toHaveBeenCalledTimes(1)
    expect(postNotificationWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ eventKey: 'event-d2' })
    )
    expect(crashed).toMatchObject({
      status: 'REJECTED',
      lastError: 'database unavailable',
      nextRetryAt: new Date(NOW.getTime() + TEN_MINUTES),
      leaseOwner: null,
      leaseExpiresAt: null
    })
    expect(delivered.status).toBe('SUCCEEDED')
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ remoteWalletNotificationDeliveryId: 'd1' }),
      'remote_wallet_notification.delivery_failed'
    )
  })
})

describe('manual retry', () => {
  function retryByHand(row: Delivery) {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE'
    } as never)
    vi.mocked(
      prismaMock.remoteWalletNotificationDelivery.findFirst
    ).mockResolvedValueOnce({
      ...row,
      attempts: [{ status: 'REJECTED' }]
    } as never)
    return retryRemoteWalletNotificationDelivery('wallet-1', row.id, 'user-1')
  }

  it('sends a refused delivery again right away, without waiting for the ten minutes', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValueOnce({ status: 500, body: '' })
    await reconcile()
    postNotificationWebhook.mockResolvedValue({ status: 200, body: 'ok' })

    await expect(retryByHand(row)).resolves.toEqual({ accepted: true })
    await reconcile()

    expect(postNotificationWebhook).toHaveBeenCalledTimes(2)
    expect(row).toMatchObject({ status: 'SUCCEEDED', attemptCount: 1 })
    expect(attempts.at(-1)).toMatchObject({ attemptNo: 2 })
  })

  it('sends an EXPIRED delivery again after its owner retries it by hand', async () => {
    const row = seed('d1')
    postNotificationWebhook.mockResolvedValue({ status: 500, body: '' })
    for (let pass = 0; pass <= 8; pass++) {
      await reconcile()
      vi.setSystemTime(Date.now() + TEN_MINUTES)
    }
    expect(row).toMatchObject({ status: 'EXPIRED', attemptCount: 8 })
    postNotificationWebhook.mockClear()
    postNotificationWebhook.mockResolvedValue({ status: 200, body: 'ok' })

    await retryByHand(row)
    await reconcile()

    expect(postNotificationWebhook).toHaveBeenCalledTimes(1)
    expect(row).toMatchObject({ status: 'SUCCEEDED', attemptCount: 1 })
    // Numbered on from the ones before it, so its request id is new too.
    expect(attempts.at(-1)).toMatchObject({ attemptNo: 9 })
  })
})
