import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// Complements activity-log.test.ts (the fire-and-forget variant): what an
// entry looks like once stored, where else it is announced, and what a
// failure of each sink does to the caller.

vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))

import { invoiceLogMetadata, logActivity } from '@/lib/activity-log'
import { getCurrentReqId, logger } from '@/lib/logger'
import { eventBus } from '@/lib/events/event-bus'

const CREATED_AT = new Date('2026-03-01T10:00:00.000Z')

/** The stored row: what was written, plus the columns the database fills. */
const stored = () =>
  vi.mocked(prismaMock.activityLog.create).mock.calls[0][0].data

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(getCurrentReqId).mockReturnValue(undefined)
  vi.mocked(prismaMock.activityLog.create).mockImplementation((async ({
    data
  }: {
    data: Record<string, unknown>
  }) => ({ id: 'log-1', createdAt: CREATED_AT, ...data })) as never)
})

describe('logActivity', () => {
  it('stores an entry at INFO, with no user and no metadata, unless told otherwise', async () => {
    const row = await logActivity({
      category: 'SERVER',
      event: 'server.settings_updated',
      message: 'Settings updated'
    })

    expect(stored()).toMatchObject({
      category: 'SERVER',
      level: 'INFO',
      event: 'server.settings_updated',
      message: 'Settings updated',
      reqId: null,
      userId: null
    })
    expect(stored().metadata).toBeUndefined()
    expect(row).toMatchObject({ id: 'log-1', level: 'INFO' })
  })

  it('stamps the entry with the id of the request that caused it', async () => {
    vi.mocked(getCurrentReqId).mockReturnValue('req-42')

    await logActivity({
      category: 'USER',
      event: 'user.nsec_exported',
      message: 'nsec exported',
      level: 'WARN',
      userId: 'user-1',
      metadata: { credentialId: 'cred-1' }
    })

    expect(stored()).toMatchObject({
      reqId: 'req-42',
      level: 'WARN',
      userId: 'user-1',
      metadata: { credentialId: 'cred-1' }
    })
  })

  it.each([
    ['INFO', 'info'],
    ['WARN', 'warn'],
    ['ERROR', 'error']
  ] as const)(
    'mirrors a %s entry into the server log at %s',
    async (level, method) => {
      await logActivity({
        category: 'CARD',
        event: 'card.payment',
        message: 'Card tapped',
        level,
        metadata: { cardId: 'card-1' }
      })

      expect(logger[method]).toHaveBeenCalledWith(
        { metadata: { cardId: 'card-1' } },
        'Card tapped'
      )
      for (const other of ['info', 'warn', 'error'] as const) {
        if (other !== method) expect(logger[other]).not.toHaveBeenCalled()
      }
    }
  )

  it('tags the mirrored line so dashboards can tell activity from debug traffic', async () => {
    await logActivity({
      category: 'CARD',
      event: 'card.payment',
      message: 'Card tapped',
      userId: 'user-1'
    })

    expect(logger.child).toHaveBeenCalledWith({
      activity: true,
      category: 'CARD',
      event: 'card.payment',
      level: 'INFO',
      userId: 'user-1'
    })
  })

  it('broadcasts the stored row to the live admin feed', async () => {
    const row = await logActivity({
      category: 'SERVER',
      event: 'server.settings_updated',
      message: 'Settings updated'
    })

    expect(eventBus.emit).toHaveBeenCalledExactlyOnceWith({
      type: 'activity:new',
      timestamp: CREATED_AT.getTime(),
      log: row
    })
  })

  it('still returns the stored row when the live feed throws', async () => {
    vi.mocked(eventBus.emit).mockImplementation(() => {
      throw new Error('broken SSE client')
    })

    await expect(
      logActivity({
        category: 'SERVER',
        event: 'server.settings_updated',
        message: 'Settings updated'
      })
    ).resolves.toMatchObject({ id: 'log-1' })
  })

  it('rejects when the row cannot be stored and announces nothing', async () => {
    vi.mocked(prismaMock.activityLog.create).mockRejectedValue(
      new Error('db down')
    )

    await expect(
      logActivity({
        category: 'SERVER',
        event: 'server.settings_updated',
        message: 'Settings updated'
      })
    ).rejects.toThrow('db down')

    expect(eventBus.emit).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalled()
  })
})

describe('invoiceLogMetadata', () => {
  const invoice = {
    id: 'inv-1',
    bolt11: 'lnbc1...',
    paymentHash: 'hash-1',
    amountSats: 2100,
    description: 'Lightning address',
    purpose: 'registration',
    status: 'PAID',
    preimage: 'preimage-1',
    metadata: { username: 'alice' },
    userId: 'user-1',
    expiresAt: new Date('2026-03-01T11:00:00.000Z'),
    paidAt: new Date('2026-03-01T10:05:00.000Z'),
    createdAt: new Date('2026-03-01T10:00:00.000Z')
  }

  it('snapshots the whole invoice with its dates as ISO strings', () => {
    expect(invoiceLogMetadata(invoice)).toEqual({
      invoiceId: 'inv-1',
      bolt11: 'lnbc1...',
      paymentHash: 'hash-1',
      amountSats: 2100,
      description: 'Lightning address',
      purpose: 'registration',
      status: 'PAID',
      preimage: 'preimage-1',
      invoiceMetadata: { username: 'alice' },
      userId: 'user-1',
      expiresAt: '2026-03-01T11:00:00.000Z',
      paidAt: '2026-03-01T10:05:00.000Z',
      createdAt: '2026-03-01T10:00:00.000Z'
    })
  })

  it('records an unpaid invoice with null payment fields instead of dropping them', () => {
    const snapshot = invoiceLogMetadata({
      ...invoice,
      status: 'PENDING',
      preimage: null,
      metadata: undefined,
      paidAt: null,
      expiresAt: undefined
    })

    expect(snapshot).toMatchObject({
      status: 'PENDING',
      preimage: null,
      invoiceMetadata: null,
      paidAt: null,
      expiresAt: null
    })
  })

  it('keeps a timestamp that already arrived as a string', () => {
    expect(
      invoiceLogMetadata({ ...invoice, paidAt: '2026-03-01T10:05:00.000Z' })
        .paidAt
    ).toBe('2026-03-01T10:05:00.000Z')
  })
})
