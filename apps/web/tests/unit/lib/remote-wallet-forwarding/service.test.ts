import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { signedInvoice } from '@/tests/helpers/bolt11'

const { authenticate, authHasPermission, resolveAccountId, assertNoCycle } =
  vi.hoisted(() => ({
    authenticate: vi.fn(),
    authHasPermission: vi.fn(),
    resolveAccountId: vi.fn(),
    assertNoCycle: vi.fn()
  }))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate, authHasPermission }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountId }))
vi.mock('@/lib/proxy/forwarding-graph', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/forwarding-graph')>()),
  assertNoForwardingCycle: assertNoCycle
}))

import {
  captureForwardingReceipt,
  getReceiveActionDto,
  getViewableReceiveActionDto,
  putReceiveAction,
  setReceiveActionEnabled
} from '@/lib/remote-wallet-forwarding/service'
import { eventBus } from '@/lib/events/event-bus'
import { ValidationError } from '@/types/server/errors'

// Revising open receipts, the uncertain-payment guard and the capture happy
// path are covered in tests/unit/lib/remote-wallet-forwarding-service.test.ts.

const enabledAt = new Date('2026-08-01T12:00:00.000Z')

const wallet = {
  id: 'wallet-1',
  userId: 'user-1',
  name: 'Shop',
  type: 'NWC',
  status: 'ACTIVE',
  config: { mode: 'SEND_RECEIVE' }
}

const revision = {
  id: 'revision-1',
  revision: 1,
  feeBps: 50,
  baseFeeMsats: BigInt(1_000),
  destinations: [
    { address: 'alice@example.com', allocationBps: 10_000, position: 0 }
  ]
}

function action(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    enabled: true,
    enabledAt,
    pausedAt: null,
    leaseExpiresAt: null,
    currentRevisionId: revision.id,
    currentRevision: revision,
    remoteWallet: { userId: 'user-1', status: 'ACTIVE' },
    ...overrides
  }
}

const input = {
  destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
}

const updatedEvent = {
  type: 'remote-wallet-forwarding:updated',
  timestamp: expect.any(Number)
}

function mockWallet(...rows: Array<Record<string, unknown> | null>) {
  const mock = vi.mocked(prismaMock.remoteWallet.findUnique)
  rows.slice(0, -1).forEach(row => mock.mockResolvedValueOnce(row as never))
  mock.mockResolvedValue(rows[rows.length - 1] as never)
}

function mockAction(...rows: Array<Record<string, unknown> | null>) {
  const mock = vi.mocked(prismaMock.remoteWalletReceiveAction.findUnique)
  rows.slice(0, -1).forEach(row => mock.mockResolvedValueOnce(row as never))
  mock.mockResolvedValue(rows[rows.length - 1] as never)
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  assertNoCycle.mockResolvedValue(undefined)
  mockWallet(wallet)
  mockAction(action())
  vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
    []
  )
  vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([])
  vi.mocked(prismaMock.remoteWalletForwardAttempt.count).mockResolvedValue(0)
  vi.mocked(prismaMock.remoteWalletForwardAttempt.findMany).mockResolvedValue(
    []
  )
  vi.mocked(
    prismaMock.remoteWalletReceiveActionRevision.aggregate
  ).mockResolvedValue({ _max: { revision: 1 } } as never)
  vi.mocked(
    prismaMock.remoteWalletReceiveActionRevision.create
  ).mockResolvedValue({ id: 'revision-2' } as never)
  vi.mocked(prismaMock.remoteWalletForwardReceipt.create).mockResolvedValue({
    id: 'receipt-1'
  } as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('getReceiveActionDto', () => {
  it.each([
    ['is not active', { status: 'DISABLED' }, 'Wallet must be active'],
    ['is not an NWC wallet', { type: 'LND' }, 'Only NWC wallets are supported'],
    [
      'can only receive',
      { config: { mode: 'RECEIVE_ONLY' } },
      'Wallet must allow both sending and receiving'
    ],
    [
      'has no readable mode',
      { config: null },
      'Wallet must allow both sending and receiving'
    ]
  ])(
    'reports a wallet that %s as ineligible, with the reason',
    async (_label, overrides, reason) => {
      mockWallet({ ...wallet, ...overrides })

      await expect(
        getReceiveActionDto('wallet-1', 'user-1')
      ).resolves.toMatchObject({ eligible: false, reason })
    }
  )

  it('describes a wallet with no forwarding plan as unconfigured and idle', async () => {
    mockAction(null)

    await expect(getReceiveActionDto('wallet-1', 'user-1')).resolves.toEqual({
      walletId: 'wallet-1',
      eligible: true,
      reason: null,
      attemptInProgress: false,
      configured: false,
      enabled: false,
      enabledAt: null,
      pausedAt: null,
      pendingReceipts: 0,
      pendingAmountMsats: 0,
      routingReserveBps: 100,
      routingReserveBaseSats: 1,
      revision: null
    })
  })

  it('counts what is still owed: unpaid legs, receipts without legs and carried reserves', async () => {
    vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
      [
        // Not split into legs yet: the whole target is pending.
        { targetAmountMsats: BigInt(98_500), legs: [] },
        // Partly paid: only the legs still open count.
        {
          targetAmountMsats: BigInt(50_000),
          legs: [
            { requestedAmountMsats: BigInt(20_000) },
            { requestedAmountMsats: BigInt(5_000) }
          ]
        }
      ] as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      { requestedAmountMsats: BigInt(1_975) }
    ] as never)
    vi.mocked(prismaMock.remoteWalletForwardAttempt.count).mockResolvedValue(1)

    await expect(
      getReceiveActionDto('wallet-1', 'user-1')
    ).resolves.toMatchObject({
      configured: true,
      enabled: true,
      enabledAt: enabledAt.toISOString(),
      pausedAt: null,
      attemptInProgress: true,
      pendingReceipts: 2,
      pendingAmountMsats: 98_500 + 25_000 + 1_975,
      revision: {
        number: 1,
        feeBps: 50,
        baseFeeSats: 1,
        destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
      }
    })

    // The two queries split the receipts: open ones, and the rest.
    const open = {
      in: ['RECEIVED', 'FORWARDING', 'PARTIAL', 'BLOCKED']
    }
    const unpaid = { notIn: ['SUCCEEDED', 'SUPERSEDED'] }
    expect(prismaMock.remoteWalletForwardReceipt.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { actionId: 'action-1', status: open },
        select: expect.objectContaining({
          legs: expect.objectContaining({ where: { status: unpaid } })
        })
      })
    )
    expect(prismaMock.remoteWalletForwardLeg.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          receipt: { actionId: 'action-1', status: { notIn: open.in } },
          status: unpaid
        }
      })
    )
    expect(prismaMock.remoteWalletForwardAttempt.count).toHaveBeenCalledWith({
      where: {
        leg: { receipt: { actionId: 'action-1' } },
        status: { in: ['PENDING', 'UNKNOWN'] }
      }
    })
  })
})

describe('getViewableReceiveActionDto', () => {
  const request = new Request('http://localhost/api/remote-wallets/wallet-1')

  beforeEach(() => {
    authenticate.mockResolvedValue({ pubkey: 'b'.repeat(64), role: 'ADMIN' })
    resolveAccountId.mockResolvedValue('admin-1')
  })

  it("shows an admin with read permission another user's forwarding plan", async () => {
    authHasPermission.mockReturnValue(true)

    await expect(
      getViewableReceiveActionDto('wallet-1', request)
    ).resolves.toMatchObject({ walletId: 'wallet-1', configured: true })
  })

  it('reports the wallet as missing to a caller who is neither owner nor permitted', async () => {
    authHasPermission.mockReturnValue(false)

    await expect(
      getViewableReceiveActionDto('wallet-1', request)
    ).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('putReceiveAction', () => {
  const nothingWritten = () => {
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  }

  it('refuses a plan for a wallet that cannot forward, before writing anything', async () => {
    mockWallet({ ...wallet, status: 'DISABLED' })

    await expect(
      putReceiveAction('wallet-1', 'user-1', input)
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Wallet must be active'
    })
    nothingWritten()
  })

  it('refuses a destination that is not a Lightning Address', async () => {
    await expect(
      putReceiveAction('wallet-1', 'user-1', {
        destinations: [{ address: 'not-an-address', allocationBps: 10_000 }]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid Lightning Address: not-an-address'
    })
    nothingWritten()
  })

  it('refuses the same destination twice with the reason as a 400', async () => {
    await expect(
      putReceiveAction('wallet-1', 'user-1', {
        destinations: [
          { address: 'alice@example.com', allocationBps: 5_000 },
          { address: ' Alice@Example.com', allocationBps: 5_000 }
        ]
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Forwarding destinations must be unique'
    })
    nothingWritten()
  })

  it('refuses a destination that would pay this wallet again, before writing anything', async () => {
    assertNoCycle.mockRejectedValue(
      new ValidationError('Forwarding destination would create a payment loop')
    )

    await expect(
      putReceiveAction('wallet-1', 'user-1', input)
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(assertNoCycle).toHaveBeenCalledWith(
      { kind: 'wallet', walletId: 'wallet-1' },
      'alice@example.com'
    )
    nothingWritten()
  })

  it.each([
    [{ feeBps: 1_001 }, 'feeBps must be between 0 and 1000'],
    [{ feeBps: -1 }, 'feeBps must be between 0 and 1000'],
    [{ feeBps: 12.5 }, 'feeBps must be between 0 and 1000'],
    [{ baseFeeSats: -1 }, 'baseFeeSats must be a nonnegative integer'],
    [{ baseFeeSats: 1.5 }, 'baseFeeSats must be a nonnegative integer']
  ])('refuses the fee %o', async (fee, message) => {
    await expect(
      putReceiveAction('wallet-1', 'user-1', { ...input, ...fee })
    ).rejects.toMatchObject({ statusCode: 400, message })
    nothingWritten()
  })

  it('stores the default fee and a normalised address when the owner sends neither', async () => {
    await putReceiveAction('wallet-1', 'user-1', {
      destinations: [{ address: '  Alice@Example.COM ', allocationBps: 10_000 }]
    })

    expect(
      prismaMock.remoteWalletReceiveActionRevision.create
    ).toHaveBeenCalledWith({
      data: {
        actionId: 'action-1',
        revision: 2,
        feeBps: 50,
        baseFeeMsats: BigInt(1_000),
        destinations: {
          create: [
            { position: 0, address: 'alice@example.com', allocationBps: 10_000 }
          ]
        }
      }
    })
  })

  it('creates a first plan paused: saving destinations alone never starts forwarding', async () => {
    mockAction(
      null,
      action({ id: 'action-new', enabled: false, enabledAt: null })
    )
    vi.mocked(prismaMock.remoteWalletReceiveAction.create).mockResolvedValue({
      id: 'action-new'
    } as never)

    const dto = await putReceiveAction('wallet-1', 'user-1', input)

    expect(prismaMock.remoteWalletReceiveAction.create).toHaveBeenCalledWith({
      data: {
        remoteWalletId: 'wallet-1',
        enabled: false,
        pausedAt: expect.any(Date)
      }
    })
    expect(
      prismaMock.remoteWalletReceiveActionRevision.create
    ).toHaveBeenCalledWith({
      data: expect.objectContaining({ actionId: 'action-new', revision: 1 })
    })
    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith({
      where: { id: 'action-new' },
      data: {
        currentRevisionId: 'revision-2',
        enabled: false,
        enabledAt: null,
        pausedAt: expect.any(Date)
      }
    })
    expect(dto.enabled).toBe(false)
    expect(eventBus.emit).toHaveBeenCalledWith(updatedEvent)
  })

  it('starts a first plan from the current whole second when the owner enables it at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-02T09:30:15.789Z'))
    mockAction(null, action({ id: 'action-new' }))
    vi.mocked(prismaMock.remoteWalletReceiveAction.create).mockResolvedValue({
      id: 'action-new'
    } as never)

    await putReceiveAction('wallet-1', 'user-1', { ...input, enabled: true })

    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith({
      where: { id: 'action-new' },
      data: expect.objectContaining({
        enabled: true,
        enabledAt: new Date('2026-08-02T09:30:15.000Z'),
        pausedAt: null
      })
    })
  })

  it('pauses an enabled plan without moving its activation time', async () => {
    await putReceiveAction('wallet-1', 'user-1', { ...input, enabled: false })

    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith({
      where: { id: 'action-1' },
      data: {
        currentRevisionId: 'revision-2',
        enabled: false,
        enabledAt,
        pausedAt: expect.any(Date)
      }
    })
  })

  it.each([
    ['was handed to another user', { ...wallet, userId: 'user-2' }, 404],
    ['was deleted', null, 404],
    ['stopped being eligible', { ...wallet, status: 'DISABLED' }, 400]
  ])(
    'writes no revision when the wallet %s while the request was waiting for the lock',
    async (_label, lockedWallet, statusCode) => {
      mockWallet(wallet, lockedWallet)

      await expect(
        putReceiveAction('wallet-1', 'user-1', input)
      ).rejects.toMatchObject({ statusCode })

      expect(
        prismaMock.remoteWalletReceiveActionRevision.create
      ).not.toHaveBeenCalled()
      expect(prismaMock.remoteWalletReceiveAction.update).not.toHaveBeenCalled()
      expect(eventBus.emit).not.toHaveBeenCalled()
    }
  )
})

describe('setReceiveActionEnabled', () => {
  it('resumes from the current whole second, so a payment settled right after is not treated as historical', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-02T09:30:15.789Z'))
    mockAction(action({ enabled: false, pausedAt: enabledAt }))

    await setReceiveActionEnabled('wallet-1', 'user-1', true)

    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith({
      where: { id: 'action-1' },
      data: {
        enabled: true,
        enabledAt: new Date('2026-08-02T09:30:15.000Z'),
        pausedAt: null
      }
    })
    expect(eventBus.emit).toHaveBeenCalledWith(updatedEvent)
  })

  it('pauses without moving the activation time', async () => {
    await setReceiveActionEnabled('wallet-1', 'user-1', false)

    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith({
      where: { id: 'action-1' },
      data: { enabled: false, enabledAt, pausedAt: expect.any(Date) }
    })
  })

  it('still lets the owner pause a wallet that is no longer eligible to forward', async () => {
    mockWallet({ ...wallet, status: 'DISABLED' })

    await setReceiveActionEnabled('wallet-1', 'user-1', false)

    expect(prismaMock.remoteWalletReceiveAction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ enabled: false })
      })
    )
  })

  it('refuses to resume forwarding on a wallet that cannot send', async () => {
    mockWallet({ ...wallet, config: { mode: 'RECEIVE_ONLY' } })

    await expect(
      setReceiveActionEnabled('wallet-1', 'user-1', true)
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Wallet must allow both sending and receiving'
    })
    expect(prismaMock.remoteWalletReceiveAction.update).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it.each([
    ['has no plan at all', null],
    ['has a plan without destinations', action({ currentRevisionId: null })]
  ])('refuses to enable a wallet that %s', async (_label, row) => {
    mockAction(row)

    await expect(
      setReceiveActionEnabled('wallet-1', 'user-1', true)
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Configure forwarding destinations first'
    })
    expect(prismaMock.remoteWalletReceiveAction.update).not.toHaveBeenCalled()
  })

  it.each([
    ['belongs to another user', [{ ...wallet, userId: 'user-2' }]],
    [
      'changed owner before the lock',
      [wallet, { ...wallet, userId: 'user-2' }]
    ],
    ['was deleted before the lock', [wallet, null]]
  ])('changes nothing for a wallet that %s', async (_label, rows) => {
    mockWallet(...rows)

    await expect(
      setReceiveActionEnabled('wallet-1', 'user-1', true)
    ).rejects.toMatchObject({ statusCode: 404 })
    expect(prismaMock.remoteWalletReceiveAction.update).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})

describe('captureForwardingReceipt', () => {
  const settledAt = Math.floor((enabledAt.getTime() + 1_000) / 1_000)
  const event = {
    eventKey: 'journal:event:1',
    walletId: 'wallet-1',
    receivedAt: enabledAt.getTime() + 1_000,
    payment: { paymentHash: 'AA'.repeat(32), amountMsats: 100_000, settledAt }
  }
  const created = () =>
    vi.mocked(prismaMock.remoteWalletForwardReceipt.create).mock.calls[0][0]
      .data as Record<string, unknown>

  it.each([
    ['has no forwarding plan', null],
    ['was never activated', action({ enabledAt: null })],
    ['has no destinations yet', action({ currentRevision: null })],
    [
      'is no longer active',
      action({ remoteWallet: { userId: 'user-1', status: 'DISABLED' } })
    ]
  ])(
    'journals nothing for a payment to a wallet that %s',
    async (_label, row) => {
      mockAction(row)

      await expect(captureForwardingReceipt(event)).resolves.toBeNull()

      expect(
        prismaMock.remoteWalletForwardReceipt.create
      ).not.toHaveBeenCalled()
      expect(eventBus.emit).not.toHaveBeenCalled()
    }
  )

  it('dates a payment without a settle time by when the event arrived', async () => {
    const payment = { paymentHash: 'aa'.repeat(32), amountMsats: 100_000 }

    await expect(
      captureForwardingReceipt({
        ...event,
        receivedAt: enabledAt.getTime() - 1,
        payment
      })
    ).resolves.toBeNull()
    await expect(
      captureForwardingReceipt({ ...event, recovered: true, payment })
    ).resolves.toBe('receipt-1')

    expect(created()).toMatchObject({
      sourceSettledAt: new Date(event.receivedAt),
      recovered: true
    })
    expect(eventBus.emit).toHaveBeenCalledExactlyOnceWith(updatedEvent)
  })

  it('reads the amount from the invoice when the wallet event carries none', async () => {
    const { bolt11, paymentHash } = signedInvoice({ sats: 100 })

    await captureForwardingReceipt({
      ...event,
      payment: { paymentHash, invoice: bolt11, settledAt }
    })

    expect(created()).toMatchObject({
      sourceInvoice: bolt11,
      grossAmountMsats: BigInt(100_000),
      retainedFeeMsats: BigInt(1_500),
      targetAmountMsats: BigInt(98_500),
      status: 'RECEIVED',
      recovered: false,
      lastError: null,
      legs: {
        create: [
          expect.objectContaining({
            destination: 'alice@example.com',
            requestedAmountMsats: BigInt(98_500)
          })
        ]
      }
    })
  })

  it('keeps a blocked receipt, with no legs to pay, when neither the event nor its invoice gives an amount', async () => {
    await captureForwardingReceipt({
      ...event,
      payment: {
        paymentHash: 'aa'.repeat(32),
        invoice: 'lnbc1garbage',
        settledAt
      }
    })

    expect(created()).toMatchObject({
      sourceInvoice: 'lnbc1garbage',
      grossAmountMsats: BigInt(0),
      targetAmountMsats: BigInt(0),
      status: 'BLOCKED',
      legs: undefined
    })
  })

  it('closes a payment the fee consumes entirely as retained, with nothing to forward', async () => {
    await captureForwardingReceipt({
      ...event,
      payment: { ...event.payment, amountMsats: 1_000 }
    })

    expect(created()).toMatchObject({
      grossAmountMsats: BigInt(1_000),
      retainedFeeMsats: BigInt(1_000),
      targetAmountMsats: BigInt(0),
      status: 'RETAINED',
      completedAt: expect.any(Date),
      lastError: null,
      legs: undefined
    })
  })

  it('creates no leg for a destination whose share rounds to zero', async () => {
    mockAction(
      action({
        currentRevision: {
          ...revision,
          destinations: [
            { address: 'alice@example.com', allocationBps: 9_999, position: 0 },
            { address: 'bob@example.com', allocationBps: 1, position: 1 }
          ]
        }
      })
    )

    await captureForwardingReceipt({
      ...event,
      payment: { ...event.payment, amountMsats: 3_000 }
    })

    expect(created()).toMatchObject({
      targetAmountMsats: BigInt(1_985),
      legs: {
        create: [
          expect.objectContaining({
            destination: 'alice@example.com',
            requestedAmountMsats: BigInt(1_985)
          })
        ]
      }
    })
  })

  it('surfaces a journal failure that is not a duplicate, so the payment is not silently dropped', async () => {
    const error = Object.assign(new Error('connection lost'), { code: 'P1001' })
    vi.mocked(prismaMock.remoteWalletForwardReceipt.create).mockRejectedValue(
      error
    )

    await expect(captureForwardingReceipt(event)).rejects.toBe(error)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})
