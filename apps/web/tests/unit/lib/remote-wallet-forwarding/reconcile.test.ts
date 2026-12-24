import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// The money invariant these tests protect: a forward is paid at most once. A
// timeout or an unknown outcome leaves the attempt journalled and waiting; a
// fresh invoice exists only after a positive rejection the wallet does not
// contradict. Wallet-lookup verdicts (settled / failed / not found / in
// flight) are covered in tests/unit/lib/remote-wallet-forwarding-reconcile.test.ts.

const {
  DestinationRejectedError,
  reportError,
  getListenerConfig,
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  fetchDestinationMetadata,
  requestDestinationInvoice,
  resolveLocalDestination,
  sweepMissedPayments,
  enqueueNotifications,
  reconcileNotifications
} = vi.hoisted(() => ({
  DestinationRejectedError: class extends Error {},
  reportError: vi.fn(),
  getListenerConfig: vi.fn(),
  getListenerNwcPayment: vi.fn(),
  listenerNwcPayment: vi.fn(),
  listenerNwcRequest: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  resolveLocalDestination: vi.fn(),
  sweepMissedPayments: vi.fn(),
  enqueueNotifications: vi.fn(),
  reconcileNotifications: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/listener-config', () => ({ getListenerConfig }))
vi.mock('@/lib/observability/report', () => ({ reportError }))
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest
}))
vi.mock('@/lib/proxy/lnurl', () => ({
  DestinationRejectedError,
  fetchDestinationMetadata,
  requestDestinationInvoice
}))
vi.mock('@/lib/proxy/local-destination', () => ({ resolveLocalDestination }))
vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint: vi.fn(async () => ({
    host: 'wallet.example',
    url: 'https://wallet.example'
  })),
  resolveApiUrl: vi.fn(async () => 'https://wallet.example'),
  resolveAddressDomain: vi.fn(async () => 'wallet.example')
}))
vi.mock('@/lib/wallet/remote-wallet-vault', () => ({
  decryptRemoteWalletConfig: vi.fn(() => ({
    connectionString: 'nostr+walletconnect://test'
  }))
}))
vi.mock('@/lib/remote-wallet-forwarding/capture-sweep', () => ({
  sweepMissedPayments
}))
vi.mock('@/lib/remote-wallet-notifications/service', () => ({
  enqueueForwardedReceiptNotifications: enqueueNotifications
}))
vi.mock('@/lib/remote-wallet-notifications/reconcile', () => ({
  reconcileRemoteWalletNotifications: reconcileNotifications
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))

import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import {
  ListenerPaymentAmbiguousError,
  ListenerUnavailableError
} from '@/lib/wallet/drivers/listener-transport'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import { FORWARD_HOP_LIMIT_ERROR } from '@/lib/proxy/forward-hops'
import { logger } from '@/lib/logger'

const TOO_SMALL =
  'Pending amount is too small to forward. It will be retried when more funds arrive.'
const INSUFFICIENT =
  'The source wallet does not have enough balance to cover this forward and its routing fee.'

const preimage = '33'.repeat(32)
const destinationHash = createHash('sha256')
  .update(Buffer.from(preimage, 'hex'))
  .digest('hex')

// Same row shapes as the existing reconciler tests, with the amounts the
// reconciler itself derives: 98_500 requested = 2_500 reserve + 96_000 invoice.
function attempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt-1',
    legId: 'leg-1',
    attemptNo: 1,
    bolt11: 'lnbc1destination',
    paymentHash: destinationHash,
    amountMsats: BigInt(96_000),
    requestId: 'request-1',
    status: 'UNKNOWN',
    preimage: null,
    routingFeeMsats: null,
    routingReserveMsats: BigInt(2_500),
    errorCode: null,
    errorMessage: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
    ...overrides
  }
}

function leg(overrides: Record<string, unknown> = {}) {
  return {
    id: 'leg-1',
    receiptId: 'receipt-1',
    position: 0,
    destination: 'alice@destination.example',
    allocationBps: 10_000,
    requestedAmountMsats: BigInt(98_500),
    forwardedAmountMsats: null,
    routingFeeMsats: null,
    routingReserveMsats: BigInt(0),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    destinationShortfallMsats: BigInt(0),
    status: 'READY',
    residual: false,
    retryCount: 0,
    nextRetryAt: new Date(),
    lastError: null,
    supersededAt: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    batchAnchorId: null,
    attempts: [] as unknown[],
    ...overrides
  }
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'receipt-1',
    actionId: 'action-1',
    revisionId: 'revision-1',
    walletId: 'wallet-1',
    userId: 'user-1',
    eventKey: 'event-1',
    sourcePaymentHash: 'aa'.repeat(32),
    sourceInvoice: null,
    grossAmountMsats: BigInt(100_000),
    retainedFeeMsats: BigInt(1_500),
    targetAmountMsats: BigInt(98_500),
    forwardedAmountMsats: BigInt(0),
    routingFeeMsats: BigInt(0),
    routingReserveMsats: BigInt(0),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    shortfallMsats: BigInt(0),
    configRevision: 1,
    status: 'FORWARDING',
    recovered: false,
    sourceSettledAt: new Date(),
    lastError: null as string | null,
    nextRetryAt: new Date(),
    leaseOwner: 'worker-1',
    leaseExpiresAt: new Date(Date.now() + 60_000),
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    action: { id: 'action-1', enabled: true },
    revision: {
      feeBps: 50,
      baseFeeMsats: BigInt(1_000),
      destinations: [
        {
          address: 'alice@destination.example',
          allocationBps: 10_000,
          position: 0
        }
      ]
    },
    wallet: { id: 'wallet-1', type: 'NWC', status: 'ACTIVE', config: {} },
    legs: [leg()],
    ...overrides
  }
}

const paidLeg = () =>
  leg({
    status: 'SUCCEEDED',
    forwardedAmountMsats: BigInt(96_000),
    routingFeeMsats: BigInt(25),
    routingReserveMsats: BigInt(2_500),
    unusedRoutingReserveMsats: BigInt(2_475)
  })

const settled = {
  ok: true,
  requestId: 'request-1',
  preimage,
  feesPaidMsats: 25
}

/** The receipt each `loadReceipt` of the pass sees; the last one repeats. */
function claimed(...rows: unknown[]) {
  const mock = vi.mocked(prismaMock.remoteWalletForwardReceipt.findUnique)
  rows.slice(0, -1).forEach(row => mock.mockResolvedValueOnce(row as never))
  mock.mockResolvedValue(rows[rows.length - 1] as never)
}

/**
 * What the leg table answers: `batch` to the queries that assemble a batch,
 * `eligible` to the re-read under the wallet lock, and `final` to the
 * receipt-wide read that decides the receipt's closing status.
 */
function legRows({
  batch = [leg()],
  eligible = batch,
  final = [paidLeg()]
}: { batch?: unknown[]; eligible?: unknown[]; final?: unknown[] } = {}) {
  vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockImplementation(
    args => {
      const where = args?.where as { receiptId?: string; OR?: unknown }
      const rows = where?.receiptId ? final : where?.OR ? eligible : batch
      return Promise.resolve(rows) as never
    }
  )
}

const run = () => reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

const dataOf = (mock: unknown) =>
  vi
    .mocked(mock as (args: { data: Record<string, unknown> }) => unknown)
    .mock.calls.map(([args]) => args.data)
const attemptWrites = () =>
  dataOf(prismaMock.remoteWalletForwardAttempt.updateMany)
const legStatusWrites = () =>
  dataOf(prismaMock.remoteWalletForwardLeg.updateMany)
    .map(data => data.status)
    .filter(Boolean)
const receiptWrites = () =>
  dataOf(prismaMock.remoteWalletForwardReceipt.updateMany)

function expectNothingPaid() {
  expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
  expect(listenerNwcPayment).not.toHaveBeenCalled()
}

function expectNoNewInvoice() {
  expect(fetchDestinationMetadata).not.toHaveBeenCalled()
  expect(requestDestinationInvoice).not.toHaveBeenCalled()
}

const rejectedLegWrite = (lastError: string) => ({
  where: { id: { in: ['leg-1'] }, status: { not: 'SUCCEEDED' } },
  data: {
    status: 'REJECTED',
    retryCount: { increment: 1 },
    nextRetryAt: expect.any(Date),
    lastError
  }
})

const blockedReceiptWrite = (lastError: string) =>
  expect.objectContaining({
    where: { id: 'receipt-1', leaseOwner: 'worker-1' },
    data: expect.objectContaining({
      status: 'BLOCKED',
      lastError,
      leaseOwner: null,
      leaseExpiresAt: null
    })
  })

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: 'receipt-1' }])
  claimed(receipt())
  vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
    []
  )
  vi.mocked(prismaMock.remoteWalletReceiveAction.findFirst).mockResolvedValue({
    id: 'action-1'
  } as never)
  vi.mocked(prismaMock.remoteWalletReceiveAction.updateMany).mockResolvedValue({
    count: 1
  })
  vi.mocked(prismaMock.remoteWalletForwardLeg.findFirst).mockResolvedValue(null)
  vi.mocked(prismaMock.remoteWalletForwardLeg.findUnique).mockResolvedValue({
    status: 'READY'
  } as never)
  vi.mocked(prismaMock.remoteWalletForwardLeg.count).mockResolvedValue(0)
  vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockResolvedValue(
    attempt({ status: 'PENDING' }) as never
  )
  for (const model of [
    prismaMock.remoteWalletForwardReceipt,
    prismaMock.remoteWalletForwardAttempt,
    prismaMock.remoteWalletForwardLeg
  ]) {
    vi.mocked(model.updateMany as () => unknown).mockResolvedValue({ count: 1 })
  }
  legRows()
  getListenerConfig.mockResolvedValue({ enabled: true, url: 'http://listener' })
  // A rejected attempt is looked up before it is retried; by default the
  // wallet confirms it failed.
  listenerNwcRequest.mockResolvedValue({ state: 'failed' })
  listenerNwcPayment.mockResolvedValue(settled)
  resolveLocalDestination.mockResolvedValue(null)
  sweepMissedPayments.mockResolvedValue(0)
  enqueueNotifications.mockResolvedValue([])
  reconcileNotifications.mockResolvedValue(undefined)
  fetchDestinationMetadata.mockResolvedValue({
    callback: 'https://destination.example/cb',
    minSendable: 1,
    maxSendable: 1_000_000,
    metadata: '[]',
    tag: 'payRequest'
  })
  requestDestinationInvoice.mockResolvedValue({
    bolt11: 'lnbc1destination',
    paymentHash: destinationHash,
    amountMsats: 96_000,
    expiresAt: new Date(Date.now() + 60_000)
  })
})

describe('claiming receipts', () => {
  it.each([
    ['is leased to another worker', receipt({ leaseOwner: 'worker-2' })],
    [
      'belongs to a plan disabled after the claim',
      receipt({ action: { id: 'action-1', enabled: false } })
    ],
    ['no longer exists', null]
  ])(
    'pays nothing and leaves a receipt alone when it %s',
    async (_label, row) => {
      claimed(row)

      await expect(run()).resolves.toEqual({
        claimed: 1,
        completed: 0,
        failed: 0
      })

      expectNoNewInvoice()
      expectNothingPaid()
      expect(
        prismaMock.remoteWalletForwardReceipt.updateMany
      ).not.toHaveBeenCalled()
      expect(
        prismaMock.remoteWalletForwardLeg.updateMany
      ).not.toHaveBeenCalled()
    }
  )

  it.each([
    [500, 10],
    [undefined, 10],
    [3, 3],
    [0, 1]
  ])(
    'claims at most one batch of ten and never fewer than one receipt (asked for %s, claims up to %s)',
    async (limit, bound) => {
      vi.mocked(prismaMock.$queryRaw).mockResolvedValue([])

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1', limit })

      const values = vi.mocked(prismaMock.$queryRaw).mock.calls[0].slice(1)
      expect(values.filter(value => typeof value === 'number')).toContain(bound)
    }
  )

  it('scopes the claim to the receipts and wallets it was asked for, ignoring blanks and repeats', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([])

    await reconcileRemoteWalletForwarding({
      workerId: 'worker-1',
      ids: ['receipt-1', '', 'receipt-1', 'receipt-2'],
      walletIds: ['wallet-1', 'wallet-1', '']
    })

    const values = vi.mocked(prismaMock.$queryRaw).mock.calls[0].slice(1)
    expect(values).toContainEqual(['receipt-1', 'receipt-2'])
    expect(values).toContainEqual(['wallet-1'])
    expect(values).not.toContainEqual(expect.arrayContaining(['']))
  })

  it('still forwards the receipts already on the books when the missed-payment sweep fails', async () => {
    sweepMissedPayments.mockRejectedValue(new Error('wallet unreachable'))

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 1,
      failed: 0
    })
    expect(listenerNwcPayment).toHaveBeenCalledOnce()
  })

  it('reports the pass as completed even when the plan lease cannot be released afterwards', async () => {
    vi.mocked(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).mockRejectedValue(new Error('db unavailable'))

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 1,
      failed: 0
    })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ remoteWalletForwardReceiptId: 'receipt-1' }),
      'remote_wallet_forwarding.action_lease_release_failed'
    )
  })
})

describe('a receipt that changes while it is being reconciled', () => {
  it('releases the receipt as it was, without paying, when forwarding is paused mid-pass', async () => {
    vi.mocked(prismaMock.remoteWalletReceiveAction.findFirst).mockResolvedValue(
      null
    )

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expectNoNewInvoice()
    expectNothingPaid()
    expect(
      vi.mocked(prismaMock.remoteWalletForwardReceipt.updateMany).mock.calls
    ).toEqual([
      [
        {
          where: { id: 'receipt-1', leaseOwner: 'worker-1' },
          data: {
            status: 'FORWARDING',
            lastError: 'Forwarding is paused',
            nextRetryAt: expect.any(Date),
            leaseOwner: null,
            leaseExpiresAt: null
          }
        }
      ]
    ])
  })

  it.each([
    ['settled by an earlier batch of the same pass', { status: 'SUCCEEDED' }],
    ['superseded by a new plan', { status: 'SUPERSEDED' }],
    ['deleted', null]
  ])(
    'mints no invoice and sends no payment for a leg that was %s',
    async (_label, current) => {
      vi.mocked(prismaMock.remoteWalletForwardLeg.findUnique).mockResolvedValue(
        current as never
      )

      await expect(run()).resolves.toMatchObject({ failed: 0 })

      expectNoNewInvoice()
      expectNothingPaid()
    }
  )

  it('pays only the leg still open on a receipt whose other legs are paid or superseded', async () => {
    const open = leg({ id: 'leg-3', position: 2 })
    claimed(
      receipt({
        status: 'PARTIAL',
        legs: [
          open,
          leg({ id: 'leg-1', position: 0, status: 'SUCCEEDED' }),
          leg({ id: 'leg-2', position: 1, status: 'SUPERSEDED' })
        ]
      })
    )
    legRows({ batch: [open] })
    vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockResolvedValue(
      attempt({ legId: 'leg-3', status: 'PENDING' }) as never
    )

    await run()

    expect(listenerNwcPayment).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        idempotencyScope: 'leg-3',
        invoice: 'lnbc1destination'
      })
    )
  })

  it.each([
    [
      'after its amount was recovered',
      [receipt({ grossAmountMsats: BigInt(0), legs: [] }), null],
      { state: 'settled', amount: 100_000 }
    ],
    ['while its legs were being prepared', [receipt(), null], undefined]
  ])(
    'pays nothing when the receipt disappears %s',
    async (_label, rows, lookup) => {
      claimed(...rows)
      if (lookup) listenerNwcRequest.mockResolvedValue(lookup)

      await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

      expectNoNewInvoice()
      expectNothingPaid()
    }
  )

  it('pays nothing when the plan was paused, or its lease lost, between the invoice and the journal', async () => {
    vi.mocked(prismaMock.remoteWalletReceiveAction.findFirst)
      .mockResolvedValueOnce({ id: 'action-1' } as never)
      .mockResolvedValue(null)
    legRows({ final: [leg()] })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expectNothingPaid()
    // Backs off, so a hot loop cannot mint one destination invoice per pass.
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['leg-1'] } },
      data: { nextRetryAt: expect.any(Date) }
    })
  })

  it('pays nothing when the pending amount changed between the invoice and the journal', async () => {
    legRows({
      eligible: [leg({ requestedAmountMsats: BigInt(150_000) })],
      final: [leg()]
    })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expectNothingPaid()
  })

  it.each(['P2002', '23505'])(
    'does not pay when another forwarding operation already journalled this attempt (%s)',
    async code => {
      vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockRejectedValue(
        { code }
      )
      legRows({ final: [leg({ status: 'REJECTED' })] })

      await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

      expect(listenerNwcPayment).not.toHaveBeenCalled()
      expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
        rejectedLegWrite(
          'Destination invoice is already owned by another forwarding operation'
        )
      )
    }
  )

  it('blocks the receipt, unpaid, when the attempt cannot be journalled', async () => {
    vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockRejectedValue(
      new Error('db unavailable')
    )

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expect(listenerNwcPayment).not.toHaveBeenCalled()
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(blockedReceiptWrite('db unavailable'))
  })

  it('sends no notification for a forward another worker finalised first', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).mockResolvedValue({ count: 0 })

    await run()

    expect(listenerNwcPayment).toHaveBeenCalledOnce()
    expect(enqueueNotifications).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledWith(
      { remoteWalletForwardReceiptId: 'receipt-1', workerId: 'worker-1' },
      'remote_wallet_forwarding.finalize_skipped_leased'
    )
  })
})

describe('a receipt captured without its source amount', () => {
  const awaiting =
    'Incoming payment amount was not reported; awaiting wallet lookup'
  const amountless = (overrides: Record<string, unknown> = {}) =>
    receipt({
      grossAmountMsats: BigInt(0),
      retainedFeeMsats: BigInt(0),
      targetAmountMsats: BigInt(0),
      status: 'BLOCKED',
      lastError: awaiting,
      legs: [],
      ...overrides
    })

  it.each([
    [
      'cannot be looked up',
      () => {
        throw new ListenerUnavailableError('Listener bridge request failed')
      }
    ],
    [
      'belongs to an invoice not settled yet',
      () => ({ state: 'pending', amount: 100_000 })
    ],
    ['is missing from the wallet answer', () => ({ state: 'settled' })],
    ['is reported as zero', () => ({ state: 'settled', amount: 0 })]
  ])(
    'stays blocked with its reason, creating no legs and paying nothing, while the amount %s',
    async (_label, lookup) => {
      claimed(amountless())
      listenerNwcRequest.mockImplementation(async () => lookup())

      await expect(run()).resolves.toEqual({
        claimed: 1,
        completed: 0,
        failed: 0
      })

      expect(
        prismaMock.remoteWalletForwardLeg.createMany
      ).not.toHaveBeenCalled()
      expectNoNewInvoice()
      expectNothingPaid()
      expect(
        vi.mocked(prismaMock.remoteWalletForwardReceipt.updateMany).mock.calls
      ).toEqual([
        [
          {
            where: { id: 'receipt-1', leaseOwner: 'worker-1' },
            data: {
              status: 'BLOCKED',
              lastError: awaiting,
              nextRetryAt: expect.any(Date),
              leaseOwner: null,
              leaseExpiresAt: null
            }
          }
        ]
      ])
    }
  )

  it('applies the fee to the amount the wallet reports, splits it into legs and forwards it in the same pass', async () => {
    claimed(amountless(), receipt())
    listenerNwcRequest.mockResolvedValue({ state: 'settled', amount: 100_000 })

    await expect(run()).resolves.toMatchObject({ completed: 1, failed: 0 })

    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith({
      where: {
        id: 'receipt-1',
        leaseOwner: 'worker-1',
        grossAmountMsats: BigInt(0)
      },
      data: {
        grossAmountMsats: BigInt(100_000),
        retainedFeeMsats: BigInt(1_500),
        targetAmountMsats: BigInt(98_500),
        routingReserveMsats: BigInt(0),
        status: 'FORWARDING',
        lastError: null,
        completedAt: null
      }
    })
    expect(prismaMock.remoteWalletForwardLeg.createMany).toHaveBeenCalledWith({
      data: [
        {
          receiptId: 'receipt-1',
          position: 0,
          destination: 'alice@destination.example',
          allocationBps: 10_000,
          requestedAmountMsats: BigInt(98_500),
          routingReserveMsats: BigInt(0)
        }
      ]
    })
    expect(listenerNwcPayment).toHaveBeenCalledOnce()
  })

  it.each([
    ['another pass already created them', 1, 1],
    ['the receipt was given an amount by someone else meanwhile', 0, 0]
  ])(
    'creates no second set of legs when %s',
    async (_label, updatedCount, existingLegs) => {
      claimed(amountless(), receipt())
      listenerNwcRequest.mockResolvedValue({
        state: 'settled',
        amount: 100_000
      })
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.updateMany
      ).mockResolvedValueOnce({ count: updatedCount })
      vi.mocked(prismaMock.remoteWalletForwardLeg.count).mockResolvedValue(
        existingLegs
      )

      await run()

      expect(
        prismaMock.remoteWalletForwardLeg.createMany
      ).not.toHaveBeenCalled()
    }
  )

  it('creates no second set of legs for a legacy receipt another pass prepared first', async () => {
    vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
      [receipt({ status: 'BLOCKED', legs: [] })] as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.count).mockResolvedValue(1)

    await run()

    expect(prismaMock.remoteWalletForwardLeg.createMany).not.toHaveBeenCalled()
    expect(prismaMock.remoteWalletForwardReceipt.update).not.toHaveBeenCalled()
  })

  it('blocks, asking no wallet and paying nothing, when the source wallet is not an NWC wallet', async () => {
    claimed(
      amountless({
        wallet: { id: 'wallet-1', type: 'LND', status: 'ACTIVE', config: {} }
      })
    )

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expect(listenerNwcRequest).not.toHaveBeenCalled()
    expectNothingPaid()
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(blockedReceiptWrite('Forwarding wallet is not NWC'))
  })
})

describe('resolving the destination', () => {
  it('waits for more funds, asking for no invoice, when the amount is under the destination minimum', async () => {
    fetchDestinationMetadata.mockResolvedValue({
      callback: 'https://destination.example/cb',
      minSendable: 96_001,
      maxSendable: 1_000_000
    })
    legRows({ final: [leg({ lastError: TOO_SMALL })] })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expectNothingPaid()
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['leg-1'] }, status: { not: 'SUCCEEDED' } },
      data: {
        status: 'READY',
        batchAnchorId: null,
        routingReserveMsats: BigInt(0),
        lastError: TOO_SMALL,
        nextRetryAt: expect.any(Date)
      }
    })
    expect(receiptWrites().at(-1)).toMatchObject({
      status: 'BLOCKED',
      lastError: TOO_SMALL
    })
  })

  it('rejects the batch, asking for no invoice, when the amount is over the destination maximum', async () => {
    fetchDestinationMetadata.mockResolvedValue({
      callback: 'https://destination.example/cb',
      minSendable: 1,
      maxSendable: 95_999
    })
    legRows({ final: [leg({ status: 'REJECTED' })] })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expectNothingPaid()
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      rejectedLegWrite(
        'The full pending amount exceeds the destination maximum'
      )
    )
  })

  it('asks for the invoice, net of the routing reserve, when the amount sits exactly on both destination limits', async () => {
    fetchDestinationMetadata.mockResolvedValue({
      callback: 'https://destination.example/cb',
      minSendable: 96_000,
      maxSendable: 96_000
    })

    await run()

    expect(requestDestinationInvoice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amountMsats: 96_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountMsats: BigInt(96_000),
        routingReserveMsats: BigInt(2_500)
      })
    })
  })

  it('blocks the receipt and pays nothing when the destination LNURL cannot be resolved', async () => {
    const error = new Error('Destination returned HTTP 500')
    fetchDestinationMetadata.mockRejectedValue(error)

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expectNothingPaid()
    expect(reportError).toHaveBeenCalledWith(error, 'forwarding-reconcile')
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(blockedReceiptWrite('Destination returned HTTP 500'))
  })

  it('waits for more funds, without contacting the destination, when a leg has nothing left to send', async () => {
    const empty = leg({ requestedAmountMsats: BigInt(0) })
    claimed(receipt({ legs: [empty] }))
    legRows({ batch: [empty], final: [empty] })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expectNoNewInvoice()
    expectNothingPaid()
    expect(legStatusWrites()).toEqual(['READY'])
  })

  it('tells the owner the source wallet is short, instead of blaming the amount, when the escalated reserve swallows the whole forward', async () => {
    claimed(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({
                status: 'REJECTED',
                errorCode: 'INSUFFICIENT_BALANCE',
                amountMsats: BigInt(38_000),
                routingReserveMsats: BigInt(60_500)
              })
            ]
          })
        ]
      })
    )
    legRows({ final: [leg({ lastError: INSUFFICIENT })] })

    await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

    expectNoNewInvoice()
    expectNothingPaid()
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'READY',
          lastError: INSUFFICIENT
        })
      })
    )
    expect(receiptWrites().at(-1)).toMatchObject({
      status: 'BLOCKED',
      lastError: INSUFFICIENT
    })
  })

  it('pays the still-valid invoice of a ruled-out attempt again, as attempt two, instead of asking the destination for another', async () => {
    claimed(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({ status: 'REJECTED', errorCode: 'payment_failed' })
            ]
          })
        ]
      })
    )
    // The wallet rules the first attempt out.
    listenerNwcRequest.mockResolvedValue({ state: 'failed' })

    await expect(run()).resolves.toMatchObject({ completed: 1, failed: 0 })

    expectNoNewInvoice()
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        attemptNo: 2,
        bolt11: 'lnbc1destination',
        paymentHash: destinationHash,
        amountMsats: BigInt(96_000)
      })
    })
    expect(listenerNwcPayment).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ invoice: 'lnbc1destination', attemptNo: 2 })
    )
  })

  describe('on this instance', () => {
    beforeEach(() => {
      resolveLocalDestination.mockResolvedValue({
        username: 'alice',
        origin: 'http://127.0.0.1:3000'
      })
    })

    it('cuts a forwarding loop at the hop limit before any invoice is minted', async () => {
      vi.mocked(prismaMock.forwardingHop.findUnique).mockResolvedValue({
        depth: 3
      } as never)
      legRows({ final: [leg({ status: 'REJECTED' })] })

      await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

      expectNoNewInvoice()
      expectNothingPaid()
      expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
        rejectedLegWrite(FORWARD_HOP_LIMIT_ERROR)
      )
    })

    it('stamps the invoice it pays one hop deeper than the payment that funded it', async () => {
      vi.mocked(prismaMock.forwardingHop.findUnique).mockResolvedValue({
        depth: 2
      } as never)

      await run()

      expect(prismaMock.forwardingHop.upsert).toHaveBeenCalledWith({
        where: { paymentHash: destinationHash },
        create: { paymentHash: destinationHash, depth: 3 },
        update: { depth: 3 }
      })
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
    })
  })
})

describe('paying a journalled attempt', () => {
  it('leaves the attempt and its leg UNKNOWN, and sends nothing more, when the wallet call times out', async () => {
    const message = 'Listener payment request outcome is unknown'
    listenerNwcPayment.mockRejectedValue(
      new ListenerPaymentAmbiguousError(message)
    )
    legRows({ final: [leg({ status: 'UNKNOWN', lastError: message })] })

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 0
    })

    expect(listenerNwcPayment).toHaveBeenCalledOnce()
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expect(attemptWrites()).toEqual([
      {
        status: 'UNKNOWN',
        errorCode: 'transport_unknown',
        errorMessage: message,
        resolvedAt: null
      }
    ])
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: {
        batchAnchorId: 'leg-1',
        status: { notIn: ['SUCCEEDED', 'SUPERSEDED'] }
      },
      data: {
        status: 'UNKNOWN',
        retryCount: { increment: 0 },
        nextRetryAt: expect.any(Date),
        lastError: message
      }
    })
    // Still in flight as far as anyone knows: not blocked, not completed.
    expect(receiptWrites().at(-1)).toMatchObject({
      status: 'FORWARDING',
      completedAt: null
    })
    expect(enqueueNotifications).not.toHaveBeenCalled()
  })

  it('keeps the journalled attempt PENDING, for the next pass to re-check, when the wallet call fails for an unknown reason', async () => {
    listenerNwcPayment.mockRejectedValue(new Error('socket hang up'))

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expect(listenerNwcPayment).toHaveBeenCalledOnce()
    // Nothing releases the attempt or its leg for a fresh invoice.
    expect(attemptWrites()).toEqual([])
    expect(legStatusWrites()).toEqual(['PENDING'])
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(blockedReceiptWrite('socket hang up'))
  })

  it.each([
    [
      'still pending',
      { ok: false, status: 'pending', requestId: 'request-1' },
      { status: 'PENDING', errorCode: 'pending', errorMessage: null },
      0
    ],
    [
      'unknown',
      {
        ok: false,
        status: 'unknown',
        requestId: 'request-1',
        error: { code: 'outcome_unknown', message: 'no answer yet' }
      },
      {
        status: 'UNKNOWN',
        errorCode: 'outcome_unknown',
        errorMessage: 'no answer yet'
      },
      0
    ],
    [
      'rejected by the wallet',
      {
        ok: false,
        status: 'rejected',
        requestId: 'request-1',
        error: { code: 'wallet_error', message: 'no route' }
      },
      {
        status: 'REJECTED',
        errorCode: 'wallet_error',
        errorMessage: 'no route'
      },
      1
    ]
  ])(
    'records an outcome %s as such, counting a retry only for a positive rejection',
    async (_label, result, written, retries) => {
      listenerNwcPayment.mockResolvedValue(result)
      legRows({ final: [leg({ status: written.status })] })

      await expect(run()).resolves.toMatchObject({ completed: 0, failed: 0 })

      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      expect(attemptWrites()).toEqual([expect.objectContaining(written)])
      expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: written.status,
            retryCount: { increment: retries }
          })
        })
      )
    }
  )

  it('marks nothing as paid when the settlement preimage does not match the invoice', async () => {
    listenerNwcPayment.mockResolvedValue({
      ...settled,
      preimage: '44'.repeat(32)
    })

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expect(attemptWrites()).toEqual([])
    expect(legStatusWrites()).not.toContain('SUCCEEDED')
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(
      blockedReceiptWrite(
        'Destination payment preimage does not match payment hash'
      )
    )
  })
})

describe('re-checking an attempt that was already sent', () => {
  const sent = (overrides: Record<string, unknown> = {}) =>
    claimed(
      receipt({
        legs: [
          leg({
            status: 'PENDING',
            batchAnchorId: 'leg-1',
            attempts: [attempt({ status: 'PENDING', ...overrides })]
          })
        ]
      })
    )

  it.each(['pending', 'unknown'])(
    'waits, sending nothing and minting nothing, while the listener journal reports the payment %s and its invoice is live',
    async status => {
      sent()
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status,
        requestId: 'request-1'
      })
      legRows({ final: [leg({ status: 'UNKNOWN' })] })

      await expect(run()).resolves.toEqual({
        claimed: 1,
        completed: 0,
        failed: 0
      })

      expectNoNewInvoice()
      expectNothingPaid()
      expect(attemptWrites()).toEqual([
        expect.objectContaining({ status: status.toUpperCase() })
      ])
      expect(legStatusWrites()).toEqual(['UNKNOWN'])
      expect(receiptWrites().at(-1)).toMatchObject({ status: 'FORWARDING' })
    }
  )

  it('completes from the listener journal without sending the payment again', async () => {
    sent()
    getListenerNwcPayment.mockResolvedValue(settled)
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findUniqueOrThrow
    ).mockResolvedValue(
      attempt({
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      }) as never
    )

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 1,
      failed: 0
    })

    expectNoNewInvoice()
    expectNothingPaid()
    expect(attemptWrites()).toEqual([
      expect.objectContaining({
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      })
    ])
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: { id: 'leg-1', status: { not: 'SUCCEEDED' } },
      data: expect.objectContaining({
        status: 'SUCCEEDED',
        forwardedAmountMsats: BigInt(96_000),
        routingFeeMsats: BigInt(25),
        unusedRoutingReserveMsats: BigInt(2_475)
      })
    })
  })

  it('resubmits the same request, never a new one, and blocks when that fails for an unknown reason', async () => {
    sent()
    getListenerNwcPayment.mockResolvedValue(null)
    listenerNwcPayment.mockRejectedValue(new Error('listener exploded'))

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expect(listenerNwcPayment).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        requestId: 'request-1',
        attemptNo: 1,
        invoice: 'lnbc1destination'
      })
    )
    expectNoNewInvoice()
    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(attemptWrites()).toEqual([])
  })

  it('pays again exactly once, as attempt two, after the journal rejects the first and the wallet rules it out', async () => {
    sent()
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'request-1'
    })
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findUnique
    ).mockResolvedValue(
      attempt({ status: 'REJECTED', errorCode: 'rejected' }) as never
    )
    listenerNwcRequest.mockResolvedValue({ state: 'failed' })

    await expect(run()).resolves.toMatchObject({ completed: 1, failed: 0 })

    expect(attemptWrites()[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'rejected'
    })
    expect(listenerNwcRequest).toHaveBeenCalledOnce()
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ attemptNo: 2 })
    })
    expect(listenerNwcPayment).toHaveBeenCalledOnce()
  })

  it('pays nothing when a rejected attempt cannot be checked because the source wallet is not an NWC wallet', async () => {
    claimed(
      receipt({
        wallet: { id: 'wallet-1', type: 'LND', status: 'ACTIVE', config: {} },
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({ status: 'REJECTED', errorCode: 'payment_failed' })
            ]
          })
        ]
      })
    )

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1
    })

    expectNoNewInvoice()
    expectNothingPaid()
  })

  it.each([
    [
      'holds no wallet error code for it',
      () => ({
        ok: false,
        status: 'rejected',
        requestId: 'request-1',
        error: { code: 'wallet_error', message: 'failed' }
      })
    ],
    ['no longer has the request', () => null],
    [
      'cannot be read',
      () => {
        throw new Error('listener down')
      }
    ]
  ])(
    'retries a ruled-out wallet_error rejection with the base reserve, not an escalated one, when the journal %s',
    async (_label, journal) => {
      claimed(
        receipt({
          legs: [
            leg({
              status: 'REJECTED',
              attempts: [
                attempt({
                  status: 'REJECTED',
                  errorCode: 'wallet_error',
                  amountMsats: BigInt(90_000)
                })
              ]
            })
          ]
        })
      )
      getListenerNwcPayment.mockImplementation(async () => journal())

      await expect(run()).resolves.toMatchObject({ failed: 0 })

      expect(requestDestinationInvoice).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ amountMsats: 96_000 })
      )
      expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
        {
          data: expect.objectContaining({
            attemptNo: 2,
            routingReserveMsats: BigInt(2_500)
          })
        }
      )
    }
  )

  it("restores the wallet's own insufficient-balance code from the journal and retries with a doubled reserve", async () => {
    claimed(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({ status: 'REJECTED', errorCode: 'wallet_error' })
            ]
          })
        ]
      })
    )
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'request-1',
      error: { code: 'wallet_error', walletErrorCode: 'INSUFFICIENT_BALANCE' }
    })
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1smaller',
      paymentHash: destinationHash,
      amountMsats: 93_000,
      expiresAt: new Date(Date.now() + 60_000)
    })

    await expect(run()).resolves.toMatchObject({ failed: 0 })

    expect(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).toHaveBeenCalledWith({
      where: { id: 'attempt-1', status: 'REJECTED', errorCode: 'wallet_error' },
      data: { errorCode: 'INSUFFICIENT_BALANCE' }
    })
    // 2_500 reserved last time, 5_000 now, plus the 500 msats that keep the
    // invoice a whole sat: 98_500 - 5_500 = 93_000.
    expect(requestDestinationInvoice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amountMsats: 93_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        attemptNo: 2,
        bolt11: 'lnbc1smaller',
        amountMsats: BigInt(93_000),
        routingReserveMsats: BigInt(5_500)
      })
    })
  })
})

// The listener reports every wallet error as `rejected`, PAYMENT_FAILED
// included, and `lib/wallet/payment-outcome.ts` says of those: the wallet may
// have given up while the HTLC was still in flight, so only a pre-flight code
// or a lookup proves the money stayed.
describe('a wallet rejection the lookup can neither confirm nor contradict', () => {
  const rejectedWith = (errorCode: string, invoiceTtlMs = 60_000) =>
    claimed(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({
                status: 'REJECTED',
                errorCode,
                expiresAt: new Date(Date.now() + invoiceTtlMs)
              })
            ]
          })
        ]
      })
    )
  const refusal = (code?: string) => () => {
    throw new DriverRemoteError(`NWC wallet error (${code}): no`, { code })
  }

  it.each(['INSUFFICIENT_BALANCE', 'QUOTA_EXCEEDED'])(
    'retries a pre-flight rejection (%s) once, as attempt two, even when the wallet refuses the lookup',
    async errorCode => {
      rejectedWith(errorCode)
      listenerNwcRequest.mockImplementation(async () => refusal('RESTRICTED')())

      await expect(run()).resolves.toMatchObject({ failed: 0 })

      expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
        { data: expect.objectContaining({ attemptNo: 2 }) }
      )
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
    }
  )

  // BUG: should wait (attempt back to UNKNOWN, no new invoice, nothing paid) until the wallet proves the PAYMENT_FAILED attempt did not settle; today it pays the destination again.
  it.fails.each([
    ['may not look payments up', refusal('RESTRICTED'), -60_000],
    ['cannot look payments up', refusal('NOT_IMPLEMENTED'), -60_000],
    ['answers the lookup with an uncoded error', refusal(), -60_000],
    [
      'may not look payments up and the first invoice is still payable',
      refusal('RESTRICTED'),
      60_000
    ]
  ])(
    'does not pay a PAYMENT_FAILED forward a second time while the wallet %s',
    async (_label, lookup, invoiceTtlMs) => {
      rejectedWith('PAYMENT_FAILED', invoiceTtlMs)
      listenerNwcRequest.mockImplementation(async () => lookup())

      await run()

      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
    }
  )
})

describe('closing the receipt', () => {
  it("keeps a receipt PARTIAL, with the unpaid leg's reason and no notification, while one destination is paid and another is not", async () => {
    const unpaid = leg({
      id: 'leg-2',
      position: 1,
      destination: 'bob@destination.example',
      requestedAmountMsats: BigInt(98_500)
    })
    claimed(
      receipt({
        status: 'PARTIAL',
        legs: [leg({ status: 'SUCCEEDED' }), unpaid]
      })
    )
    listenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'request-1',
      error: { code: 'wallet_error', message: 'no route' }
    })
    legRows({
      batch: [unpaid],
      final: [
        paidLeg(),
        { ...unpaid, status: 'REJECTED', lastError: 'no route' }
      ]
    })

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 0
    })

    expect(receiptWrites().at(-1)).toMatchObject({
      status: 'PARTIAL',
      forwardedAmountMsats: BigInt(96_000),
      lastError: 'no route',
      completedAt: null,
      leaseOwner: null
    })
    expect(enqueueNotifications).not.toHaveBeenCalled()
  })
})

describe('after a completed forward', () => {
  it('delivers the forwarded notifications it enqueued', async () => {
    enqueueNotifications.mockResolvedValue(['delivery-1', 'delivery-2'])

    await expect(run()).resolves.toMatchObject({ completed: 1 })

    expect(enqueueNotifications).toHaveBeenCalledExactlyOnceWith('receipt-1')
    expect(reconcileNotifications).toHaveBeenCalledExactlyOnceWith({
      ids: ['delivery-1', 'delivery-2']
    })
  })

  it('keeps the forward completed when notification delivery fails', async () => {
    enqueueNotifications.mockResolvedValue(['delivery-1'])
    reconcileNotifications.mockRejectedValue(new Error('relay timeout'))

    await expect(run()).resolves.toEqual({
      claimed: 1,
      completed: 1,
      failed: 0
    })

    expect(receiptWrites().map(data => data.status)).toEqual(['COMPLETED'])
    expect(reportError).not.toHaveBeenCalled()
  })
})
