import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const {
  DestinationRejectedError,
  reportError,
  getListenerConfig,
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  fetchDestinationMetadata,
  requestDestinationInvoice
} = vi.hoisted(() => ({
  DestinationRejectedError: class extends Error {},
  reportError: vi.fn(),
  getListenerConfig: vi.fn(),
  getListenerNwcPayment: vi.fn(),
  listenerNwcPayment: vi.fn(),
  listenerNwcRequest: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn()
}))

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
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
}))

import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import {
  ListenerPaymentAmbiguousError,
  ListenerUnavailableError
} from '@/lib/wallet/drivers/listener-transport'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import { logger } from '@/lib/logger'

const preimage = '33'.repeat(32)
const destinationHash = createHash('sha256')
  .update(Buffer.from(preimage, 'hex'))
  .digest('hex')

function attempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt-1',
    legId: 'leg-1',
    attemptNo: 1,
    bolt11: 'lnbc1destination',
    paymentHash: destinationHash,
    amountMsats: BigInt(96_500),
    requestId: 'request-1',
    status: 'UNKNOWN',
    preimage: null,
    routingFeeMsats: null,
    routingReserveMsats: BigInt(2_000),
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
    routingReserveMsats: BigInt(2_000),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    destinationShortfallMsats: BigInt(0),
    status: 'READY',
    retryCount: 0,
    nextRetryAt: new Date(),
    lastError: null,
    supersededAt: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    batchAnchorId: null,
    attempts: [],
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
    routingReserveMsats: BigInt(2_000),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    shortfallMsats: BigInt(0),
    configRevision: 1,
    status: 'FORWARDING',
    recovered: false,
    sourceSettledAt: new Date(),
    lastError: null,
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

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(prismaMock.remoteWalletForwardAttempt.findMany).mockResolvedValue(
    []
  )
  vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: 'receipt-1' }])
  vi.mocked(prismaMock.remoteWalletForwardReceipt.findUnique).mockResolvedValue(
    receipt() as never
  )
  vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
    []
  )
  vi.mocked(prismaMock.remoteWalletReceiveAction.findFirst).mockResolvedValue({
    id: 'action-1'
  } as never)
  vi.mocked(prismaMock.remoteWalletForwardLeg.findFirst).mockResolvedValue({
    id: 'leg-1'
  } as never)
  // reconcileOne re-reads each leg before dispatching so a leg already settled
  // by an earlier batch in the same pass is skipped.
  vi.mocked(prismaMock.remoteWalletForwardLeg.findUnique).mockResolvedValue({
    status: 'READY'
  } as never)
  vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockResolvedValue(
    attempt({ status: 'PENDING' }) as never
  )
  vi.mocked(prismaMock.remoteWalletForwardReceipt.updateMany).mockResolvedValue(
    {
      count: 1
    }
  )
  vi.mocked(prismaMock.remoteWalletForwardAttempt.updateMany).mockResolvedValue(
    {
      count: 1
    }
  )
  vi.mocked(prismaMock.remoteWalletForwardLeg.updateMany).mockResolvedValue({
    count: 1
  })
  vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockImplementation(
    args => {
      const where = args?.where as
        | { receiptId?: string; destination?: string; batchAnchorId?: string }
        | undefined
      if (where?.receiptId) {
        return Promise.resolve([
          leg({
            status: 'SUCCEEDED',
            forwardedAmountMsats: BigInt(98_500),
            routingFeeMsats: BigInt(25),
            routingReserveMsats: BigInt(2_000),
            unusedRoutingReserveMsats: BigInt(1_975)
          })
        ]) as never
      }
      return Promise.resolve([leg()]) as never
    }
  )
  getListenerConfig.mockResolvedValue({ enabled: true, url: 'http://listener' })
  // A rejected attempt is looked up before it is retried; by default the
  // wallet confirms it failed.
  listenerNwcRequest.mockResolvedValue({ state: 'failed' })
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

describe('remote wallet forwarding reconciler', () => {
  it('keeps the full pending amount ready when it is still too small to send', async () => {
    const first = leg({ requestedAmountMsats: BigInt(1_000) })
    const second = leg({
      id: 'leg-2',
      receiptId: 'receipt-2',
      requestedAmountMsats: BigInt(1_000)
    })
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        targetAmountMsats: BigInt(1_000),
        routingReserveMsats: BigInt(0),
        status: 'RECEIVED',
        legs: [first]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockImplementation(
      args => {
        const where = args?.where as
          { receiptId?: string; destination?: string } | undefined
        if (where?.receiptId) return Promise.resolve([first]) as never
        if (where?.destination) return Promise.resolve([first, second]) as never
        return Promise.resolve([]) as never
      }
    )

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ['leg-1', 'leg-2'] } }),
        data: expect.objectContaining({
          status: 'READY',
          batchAnchorId: null
        })
      })
    )
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'BLOCKED',
          lastError:
            'Pending amount is too small to forward. It will be retried when more funds arrive.'
        })
      })
    )
  })

  it('attempts the complete accumulated amount and distributes its reserve safely', async () => {
    const first = leg({ requestedAmountMsats: BigInt(1_000) })
    const second = leg({
      id: 'leg-2',
      receiptId: 'receipt-2',
      requestedAmountMsats: BigInt(2_000)
    })
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        targetAmountMsats: BigInt(1_000),
        routingReserveMsats: BigInt(0),
        status: 'RECEIVED',
        legs: [first]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockResolvedValue(
      attempt({
        status: 'PENDING',
        amountMsats: BigInt(1_000),
        routingReserveMsats: BigInt(2_000)
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockImplementation(
      args => {
        const where = args?.where as
          | { receiptId?: string; destination?: string; batchAnchorId?: string }
          | undefined
        if (where?.receiptId) {
          const source = where.receiptId === 'receipt-2' ? second : first
          return Promise.resolve([
            {
              ...source,
              status: 'SUCCEEDED',
              forwardedAmountMsats: source.requestedAmountMsats,
              routingFeeMsats: BigInt(0)
            }
          ]) as never
        }
        if (where?.destination || where?.batchAnchorId)
          return Promise.resolve([first, second]) as never
        return Promise.resolve([]) as never
      }
    )
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1accumulated',
      paymentHash: destinationHash,
      amountMsats: 1_000,
      expiresAt: new Date(Date.now() + 60_000)
    })
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 0
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 1_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          legId: 'leg-1',
          amountMsats: BigInt(1_000),
          routingReserveMsats: BigInt(2_000)
        })
      })
    )
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['leg-1', 'leg-2'] } },
        data: expect.objectContaining({
          batchAnchorId: 'leg-1',
          status: 'PENDING'
        })
      })
    )
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'leg-1',
        batchAnchorId: 'leg-1',
        status: 'PENDING'
      },
      data: {
        routingReserveMsats: BigInt(667),
        nextRetryAt: expect.any(Date)
      }
    })
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'leg-2',
        batchAnchorId: 'leg-1',
        status: 'PENDING'
      },
      data: {
        routingReserveMsats: BigInt(1_333),
        nextRetryAt: expect.any(Date)
      }
    })
  })

  it('adds new receipts to a safely rejected pending batch before retrying', async () => {
    const current = leg({
      id: 'leg-new',
      requestedAmountMsats: BigInt(2_000)
    })
    const previous = leg({
      id: 'leg-old',
      receiptId: 'receipt-old',
      requestedAmountMsats: BigInt(3_000),
      status: 'REJECTED',
      batchAnchorId: 'leg-old'
    })
    const rejected = attempt({
      id: 'attempt-old',
      legId: 'leg-old',
      status: 'REJECTED',
      amountMsats: BigInt(1_000),
      routingReserveMsats: BigInt(2_000),
      errorCode: 'temporary_failure',
      resolvedAt: new Date()
    })
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        targetAmountMsats: BigInt(2_000),
        routingReserveMsats: BigInt(0),
        status: 'RECEIVED',
        legs: [current]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findFirst).mockResolvedValue({
      batchAnchorId: 'leg-old'
    } as never)
    // The batch's latest attempt; the last look for a settled one finds none.
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).mockImplementation(((args: { where?: { status?: string } }) =>
      Promise.resolve(
        args.where?.status === 'SUCCEEDED' ? null : rejected
      )) as never)
    vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mockResolvedValue(
      attempt({
        id: 'attempt-new',
        legId: 'leg-old',
        attemptNo: 2,
        status: 'PENDING',
        amountMsats: BigInt(3_000),
        routingReserveMsats: BigInt(2_000)
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockImplementation(
      args => {
        const where = args?.where as
          | {
              receiptId?: string
              destination?: string
              batchAnchorId?: string | null
            }
          | undefined
        if (where?.receiptId) {
          const source = where.receiptId === 'receipt-old' ? previous : current
          return Promise.resolve([
            {
              ...source,
              status: 'SUCCEEDED',
              forwardedAmountMsats: source.requestedAmountMsats,
              routingFeeMsats: BigInt(0)
            }
          ]) as never
        }
        if (where?.batchAnchorId === null)
          return Promise.resolve([current]) as never
        if (where?.destination || where?.batchAnchorId === 'leg-old')
          return Promise.resolve([previous, current]) as never
        return Promise.resolve([]) as never
      }
    )
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1grown',
      paymentHash: destinationHash,
      amountMsats: 3_000,
      expiresAt: new Date(Date.now() + 60_000)
    })
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 0
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 3_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          legId: 'leg-old',
          attemptNo: 2,
          amountMsats: BigInt(3_000)
        })
      })
    )
  })

  it('persists an attempt before paying and completes a claimed receipt', async () => {
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 1, failed: 0 })
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledOnce()
    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 96_000 })
    )
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          routingReserveMsats: BigInt(2_000),
          routingFeeMsats: BigInt(25),
          unusedRoutingReserveMsats: BigInt(1_975),
          routingFeeOverageMsats: BigInt(0)
        })
      })
    )
    expect(
      vi.mocked(prismaMock.remoteWalletForwardAttempt.create).mock
        .invocationCallOrder[0]
    ).toBeLessThan(listenerNwcPayment.mock.invocationCallOrder[0])
  })

  it('joins an ambiguous journal request without creating or publishing a new attempt', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [leg({ status: 'UNKNOWN', attempts: [attempt()] })]
      }) as never
    )
    getListenerNwcPayment.mockResolvedValue(null)
    listenerNwcPayment.mockRejectedValue(
      new ListenerPaymentAmbiguousError('outcome unknown')
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      leg({ status: 'UNKNOWN', lastError: 'outcome unknown' })
    ] as never)

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result.failed).toBe(0)
    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(listenerNwcPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requestId: 'request-1', attemptNo: 1 })
    )
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
  })

  it('requests a smaller fresh invoice after terminal insufficient balance', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({
                status: 'REJECTED',
                amountMsats: BigInt(98_500),
                routingReserveMsats: BigInt(0),
                errorCode: 'INSUFFICIENT_BALANCE',
                resolvedAt: new Date()
              })
            ]
          })
        ]
      }) as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 96_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          attemptNo: 2,
          routingReserveMsats: BigInt(2_500)
        })
      })
    )
  })

  it('recognizes legacy insufficient-balance attempts that stored only wallet_error', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({
                status: 'REJECTED',
                amountMsats: BigInt(98_500),
                routingReserveMsats: BigInt(0),
                errorCode: 'wallet_error',
                errorMessage:
                  'Insufficient balance remaining to make the requested payment',
                resolvedAt: new Date()
              })
            ]
          })
        ]
      }) as never
    )
    getListenerNwcPayment.mockResolvedValue(null)
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 96_000 })
    )
  })

  it('doubles the prior reserve after another terminal insufficient balance', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'REJECTED',
            attempts: [
              attempt({
                status: 'REJECTED',
                routingReserveMsats: BigInt(2_000),
                errorCode: 'INSUFFICIENT_BALANCE',
                resolvedAt: new Date()
              })
            ]
          })
        ]
      }) as never
    )
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1destination2',
      paymentHash: destinationHash,
      amountMsats: 94_000,
      expiresAt: new Date(Date.now() + 60_000)
    })
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 94_000 })
    )
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          routingReserveMsats: BigInt(4_500)
        })
      })
    )
  })

  it('persists the raw NWC insufficient-balance code for a safe retry', async () => {
    listenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'request-1',
      error: {
        code: 'wallet_error',
        walletErrorCode: 'INSUFFICIENT_BALANCE',
        message: 'Insufficient balance remaining'
      }
    })
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      leg({ status: 'REJECTED', lastError: 'Insufficient balance remaining' })
    ] as never)

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'REJECTED',
          errorCode: 'INSUFFICIENT_BALANCE'
        })
      })
    )
  })

  it('does nothing when another worker already owns every claimable receipt', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([])

    await expect(
      reconcileRemoteWalletForwarding({ workerId: 'worker-2' })
    ).resolves.toEqual({ claimed: 0, completed: 0, failed: 0 })
    expect(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  it('claims work through a per-wallet action lease', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([])

    await reconcileRemoteWalletForwarding({ workerId: 'worker-2' })

    const template = vi.mocked(prismaMock.$queryRaw).mock.calls[0]?.[0]
    expect(Array.from(template as readonly string[]).join('')).toContain(
      'UPDATE "RemoteWalletReceiveAction" action'
    )
    expect(Array.from(template as readonly string[]).join('')).toContain(
      'action."leaseExpiresAt"'
    )
  })

  it('audits routing fees that exceed the planned reserve', async () => {
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 2_500
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          routingReserveMsats: BigInt(2_000),
          unusedRoutingReserveMsats: BigInt(0),
          routingFeeOverageMsats: BigInt(500)
        })
      })
    )
  })

  it('does not dispatch a stale leg superseded during destination resolution', async () => {
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([])

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  it('turns a legacy small blocked receipt into accumulated pending funds', async () => {
    const pendingLeg = leg({
      requestedAmountMsats: BigInt(2_000),
      routingReserveMsats: BigInt(0)
    })
    const legacy = receipt({
      targetAmountMsats: BigInt(2_000),
      routingReserveMsats: BigInt(0),
      status: 'BLOCKED',
      lastError:
        'Forwarding amount is too small for all configured destinations',
      legs: []
    })
    const pending = receipt({
      targetAmountMsats: BigInt(2_000),
      routingReserveMsats: BigInt(0),
      status: 'RECEIVED',
      lastError: null,
      legs: [pendingLeg]
    })
    vi.mocked(prismaMock.remoteWalletForwardReceipt.findUnique)
      .mockResolvedValueOnce(legacy as never)
      .mockResolvedValueOnce(pending as never)
    vi.mocked(prismaMock.remoteWalletForwardReceipt.findMany).mockResolvedValue(
      [legacy] as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.count).mockResolvedValue(0)
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      pendingLeg
    ] as never)

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(prismaMock.remoteWalletForwardLeg.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          receiptId: 'receipt-1',
          requestedAmountMsats: BigInt(2_000)
        })
      ]
    })
    expect(prismaMock.remoteWalletForwardReceipt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'RECEIVED',
          lastError: null
        })
      })
    )
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
  })

  it('closes a recovered sub-fee source payment as retained without creating legs', async () => {
    const missingAmount = receipt({
      grossAmountMsats: BigInt(0),
      retainedFeeMsats: BigInt(0),
      targetAmountMsats: BigInt(0),
      status: 'BLOCKED',
      legs: []
    })
    const retained = receipt({
      grossAmountMsats: BigInt(1_000),
      retainedFeeMsats: BigInt(1_000),
      targetAmountMsats: BigInt(0),
      status: 'RETAINED',
      legs: []
    })
    vi.mocked(prismaMock.remoteWalletForwardReceipt.findUnique)
      .mockResolvedValueOnce(missingAmount as never)
      .mockResolvedValueOnce(retained as never)
    listenerNwcRequest.mockResolvedValue({ state: 'settled', amount: 1_000 })

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 1, failed: 0 })
    expect(prismaMock.remoteWalletForwardLeg.createMany).not.toHaveBeenCalled()
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'RETAINED' })
      })
    )
  })
})

describe('remote wallet forwarding safety', () => {
  it('carries an unused routing reserve forward as a residual leg', async () => {
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })
    vi.mocked(prismaMock.remoteWalletForwardLeg.findFirst).mockResolvedValue(
      null as never
    )

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(prismaMock.remoteWalletForwardLeg.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          destination: 'alice@destination.example',
          requestedAmountMsats: BigInt(1_975),
          residual: true
        })
      })
    )
  })

  it('adds the residual to an existing open carry instead of creating another', async () => {
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      preimage,
      feesPaidMsats: 25
    })
    vi.mocked(prismaMock.remoteWalletForwardLeg.findFirst).mockResolvedValue(
      leg({
        id: 'carry-1',
        residual: true,
        status: 'READY',
        requestedAmountMsats: BigInt(500)
      }) as never
    )

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(prismaMock.remoteWalletForwardLeg.create).not.toHaveBeenCalled()
    expect(prismaMock.remoteWalletForwardLeg.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'carry-1' },
        data: expect.objectContaining({
          requestedAmountMsats: BigInt(2_475)
        })
      })
    )
  })

  it('never fails a receipt whose destination was already paid when the batch drifted', async () => {
    // The settled attempt covers less than the members now claim, which used to
    // throw and re-block the receipt forever with the money already gone.
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'PENDING',
            attempts: [attempt({ status: 'SUCCEEDED', preimage })]
          })
        ]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      leg({ status: 'PENDING', requestedAmountMsats: BigInt(500_000) })
    ] as never)

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result.failed).toBe(0)
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'SUCCEEDED' })
      })
    )
  })

  it.each([
    ['with a settled state', { state: 'settled' }],
    ['through the preimage alone', { fees_paid: undefined }]
  ])(
    'completes instead of paying twice when a rejected attempt actually settled, reported %s',
    async (_label, reported) => {
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.findUnique
      ).mockResolvedValue(
        receipt({
          legs: [
            leg({
              status: 'REJECTED',
              attempts: [
                attempt({ status: 'REJECTED', errorCode: 'payment_failed' })
              ]
            })
          ]
        }) as never
      )
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue(
        attempt({
          status: 'SUCCEEDED',
          preimage,
          routingFeeMsats: BigInt(25)
        }) as never
      )
      listenerNwcRequest.mockResolvedValue({
        preimage,
        fees_paid: 25,
        ...reported
      })

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
    }
  )

  const rejectedLeg = (
    expiresAt = new Date(Date.now() + 60_000),
    errorCode = 'payment_failed'
  ) =>
    vi
      .mocked(prismaMock.remoteWalletForwardReceipt.findUnique)
      .mockResolvedValue(
        receipt({
          legs: [
            leg({
              status: 'REJECTED',
              attempts: [
                attempt({
                  status: 'REJECTED',
                  errorCode,
                  expiresAt
                })
              ]
            })
          ]
        }) as never
      )

  // Nothing here proves the money did not go out, so none of it may lead to a
  // second invoice. The attempt goes back to UNKNOWN with its leg, which is
  // what the next pass and the config-change guards read.
  it.each([
    ['is in flight', () => ({ state: 'pending' }), undefined],
    [
      'is in flight and its invoice expired',
      () => ({ state: 'pending' }),
      new Date(Date.now() - 60_000)
    ],
    [
      'only has its invoice reported as expired',
      () => ({ type: 'outgoing', state: 'expired' }),
      new Date(Date.now() - 60_000)
    ],
    ['settled without a preimage', () => ({ state: 'settled' }), undefined],
    ['comes back without a state or a preimage', () => ({}), undefined],
    [
      'is a hold invoice the wallet issued itself, with the funds locked',
      () => ({ type: 'incoming', state: 'accepted' }),
      undefined
    ],
    [
      'meets a busy wallet',
      () => {
        throw new DriverRemoteError('NWC wallet error (RATE_LIMITED): slow', {
          code: 'RATE_LIMITED'
        })
      },
      new Date(Date.now() - 60_000)
    ],
    [
      'cannot be looked up',
      () => {
        throw new ListenerUnavailableError('Listener bridge request failed')
      },
      new Date(Date.now() - 60_000)
    ]
  ])(
    'waits instead of paying again when a rejected attempt %s',
    async (_label, lookup, expiresAt) => {
      rejectedLeg(expiresAt)
      listenerNwcRequest.mockImplementation(async () => lookup())

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
      const attemptWrites = vi
        .mocked(prismaMock.remoteWalletForwardAttempt.updateMany)
        // Without the cleanup of a completed batch, which goes by invoice.
        .mock.calls.filter(([args]) => args.where?.id || args.where?.legId)
        .map(([args]) => (args.data as { status: string }).status)
      expect(attemptWrites).toEqual(['UNKNOWN'])
      expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'UNKNOWN' })
        })
      )
    }
  )

  // Once the invoice expires the wallet may only say so, whatever became of the
  // payment. The rejection then stands on what is already known about it.
  it.each(['INSUFFICIENT_BALANCE', 'payment_failed_confirmed'])(
    'pays again after a rejection with %s when the invoice is reported expired',
    async errorCode => {
      rejectedLeg(new Date(Date.now() - 60_000), errorCode)
      listenerNwcRequest.mockResolvedValue({ state: 'expired' })

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(requestDestinationInvoice).toHaveBeenCalled()
    }
  )

  // An attempt stored before the wallet's own code was kept: the journal still
  // has it, and it has to be read before the rejection is judged.
  it('reads the wallet code of an old rejection before judging it', async () => {
    rejectedLeg(new Date(Date.now() - 60_000), 'wallet_error')
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      error: { code: 'wallet_error', walletErrorCode: 'QUOTA_EXCEEDED' }
    })
    listenerNwcRequest.mockResolvedValue({ state: 'expired' })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalled()
  })

  it('records that the wallet reported a rejected attempt as failed', async () => {
    rejectedLeg()

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(
      vi.mocked(prismaMock.remoteWalletForwardAttempt.updateMany).mock
        .calls[0][0].data
    ).toMatchObject({
      status: 'REJECTED',
      errorCode: 'payment_failed_confirmed'
    })
  })

  it.each([
    ['PAYMENT_FAILED', { state: 'failed' }, 'payment_failed_confirmed'],
    ['PAYMENT_FAILED', { state: 'pending' }, 'PAYMENT_FAILED']
  ])(
    'checks a fresh %s rejection with the wallet at once, which answers %o',
    async (walletErrorCode, lookup, stored) => {
      listenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: 'request-1',
        error: { code: 'wallet_error', message: 'no', walletErrorCode }
      })
      listenerNwcRequest.mockResolvedValue(lookup)

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(listenerNwcRequest).toHaveBeenCalledOnce()
      expect(
        prismaMock.remoteWalletForwardAttempt.updateMany
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'REJECTED',
            errorCode: stored
          })
        })
      )
    }
  )

  // The invoice can still be paid, so only a settlement or a failure the wallet
  // reports ends the wait. The failure is recorded while it still says so.
  describe('an unknown attempt with a live invoice', () => {
    const unknownLive = (status = 'unknown') => {
      const unknown = attempt()
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.findUnique
      ).mockResolvedValue(
        receipt({
          legs: [leg({ status: 'UNKNOWN', attempts: [unknown] })]
        }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status,
        error: { code: 'outcome_unknown', message: 'still unknown' }
      })
      return unknown
    }
    const attemptWrites = () =>
      vi
        .mocked(prismaMock.remoteWalletForwardAttempt.updateMany)
        // Without the cleanup of a completed batch, which goes by invoice.
        .mock.calls.filter(([args]) => args.where?.id || args.where?.legId)
        .map(([args]) => (args.data as { status: string }).status)

    it.each([
      ['is in flight', () => ({ state: 'pending' })],
      [
        'is not known to the wallet yet',
        () => {
          throw new DriverRemoteError('NWC wallet error (NOT_FOUND): no', {
            code: 'NOT_FOUND'
          })
        }
      ],
      ['is reported expired', () => ({ state: 'expired' })]
    ])('keeps waiting while the payment %s', async (_label, lookup) => {
      unknownLive()
      listenerNwcRequest.mockImplementation(async () => lookup())

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(listenerNwcRequest).toHaveBeenCalledOnce()
      expect(attemptWrites()).toEqual(['UNKNOWN'])
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
    })

    it('does not ask while the listener still waits for the wallet', async () => {
      unknownLive('pending')

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expect(attemptWrites()).toEqual(['PENDING'])
    })

    it('does not take the failure of an earlier attempt on the same invoice for its own', async () => {
      unknownLive()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findMany
      ).mockResolvedValue([
        attempt({
          id: 'earlier',
          status: 'REJECTED',
          errorCode: 'payment_failed_confirmed',
          createdAt: new Date(Date.now() - 600_000)
        })
      ] as never)

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(attemptWrites()).toEqual(['UNKNOWN'])
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
    })

    it('retries once the wallet reports it failed', async () => {
      const unknown = unknownLive()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue({
        ...unknown,
        status: 'REJECTED',
        errorCode: 'payment_failed_confirmed'
      } as never)

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(attemptWrites().slice(0, 2)).toEqual(['UNKNOWN', 'REJECTED'])
      expect(
        prismaMock.remoteWalletForwardAttempt.updateMany
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            errorCode: 'payment_failed_confirmed'
          })
        })
      )
      expect(requestDestinationInvoice).toHaveBeenCalled()
    })
  })

  // The pass after a wait: the journal still says rejected, so the attempt is
  // re-read from there (which restores the wallet's own error code) and the
  // wallet is asked again before anything is paid.
  it('re-checks a waiting attempt on the next pass instead of retrying it', async () => {
    const waiting = attempt({
      status: 'UNKNOWN',
      errorCode: 'payment_in_flight'
    })
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [leg({ status: 'UNKNOWN', attempts: [waiting] })]
      }) as never
    )
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      error: { code: 'wallet_error', walletErrorCode: 'INSUFFICIENT_BALANCE' }
    })
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findUnique
    ).mockResolvedValue({ ...waiting, status: 'REJECTED' } as never)
    listenerNwcRequest.mockResolvedValue({ state: 'pending' })

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result.failed).toBe(0)
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
    const writes = vi
      .mocked(prismaMock.remoteWalletForwardAttempt.updateMany)
      .mock.calls.map(([args]) => args.data as Record<string, unknown>)
    expect(writes.map(w => w.status)).toEqual(['REJECTED', 'UNKNOWN'])
    expect(writes[0].errorCode).toBe('INSUFFICIENT_BALANCE')
  })

  // The journal says rejected, but the settlement webhook marked the attempt
  // SUCCEEDED before it was re-read: the batch completes, nothing is paid again.
  it.each([
    ['a live invoice', 60_000],
    ['an expired invoice', -60_000]
  ])(
    'completes an attempt the webhook settled mid-pass, with %s',
    async (_label, ttlMs) => {
      const unknown = attempt({ expiresAt: new Date(Date.now() + ttlMs) })
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.findUnique
      ).mockResolvedValue(
        receipt({
          legs: [leg({ status: 'UNKNOWN', attempts: [unknown] })]
        }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        error: { code: 'wallet_error', message: 'payment failed' }
      })
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      } as never)

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'SUCCEEDED' })
        })
      )
    }
  )

  // The rejected attempt was cleared for a retry and a fresh invoice was
  // requested; a settlement landed meanwhile, here on an older attempt than
  // the latest. The batch completes and nothing is paid again. Legs that
  // joined the batch after the settled attempt are released first: it did not
  // pay for them.
  it('completes instead of paying when an attempt settles before the next one is created', async () => {
    rejectedLeg()
    const settledAt = new Date(Date.now() - 600_000)
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).mockResolvedValue(
      attempt({
        id: 'attempt-0',
        attemptNo: 0,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25),
        createdAt: settledAt
      }) as never
    )

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result.failed).toBe(0)
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
    const legWrites = vi.mocked(prismaMock.remoteWalletForwardLeg.updateMany)
      .mock.calls
    const released = legWrites.findIndex(
      ([args]) => (args.data as { status?: string }).status === 'READY'
    )
    const completed = legWrites.findIndex(
      ([args]) => (args.data as { status?: string }).status === 'SUCCEEDED'
    )
    expect(legWrites[released][0]).toEqual({
      where: {
        batchAnchorId: 'leg-1',
        status: { notIn: ['SUCCEEDED', 'SUPERSEDED'] },
        createdAt: { gt: settledAt }
      },
      data: expect.objectContaining({ batchAnchorId: null, status: 'READY' })
    })
    expect(completed).toBeGreaterThan(released)
  })

  // `not_started` from a resubmission only says this submission was not
  // dispatched. With the journal out of reach the first one may have been, so
  // the outcome is unknown until the wallet rules the payment out.
  describe('a resubmission the listener reports as not started', () => {
    const notStarted = {
      ok: false,
      status: 'not_started',
      requestId: 'request-1',
      error: { code: 'wallet_not_ready', message: 'Listener circuit is open' }
    }
    const resubmitted = () => {
      const unknown = attempt()
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.findUnique
      ).mockResolvedValue(
        receipt({
          legs: [leg({ status: 'UNKNOWN', attempts: [unknown] })]
        }) as never
      )
      getListenerNwcPayment.mockResolvedValue(null)
      listenerNwcPayment.mockResolvedValue(notStarted)
      return unknown
    }
    const attemptWrites = () =>
      vi
        .mocked(prismaMock.remoteWalletForwardAttempt.updateMany)
        // Without the cleanup of a completed batch, which goes by invoice.
        .mock.calls.filter(([args]) => args.where?.id || args.where?.legId)
        .map(([args]) => (args.data as { status: string }).status)
    const refuses = () => {
      throw new DriverRemoteError('NWC wallet error (RESTRICTED): no', {
        code: 'RESTRICTED'
      })
    }

    it.each([
      ['the wallet refuses the lookup', refuses, 'unknown_attempt_unproven'],
      [
        'the bridge is down',
        () => {
          throw new ListenerUnavailableError('Listener bridge request failed')
        },
        'unknown_attempt_lookup_failed'
      ],
      ['the payment is in flight', () => ({ state: 'pending' }), null]
    ])('waits while %s', async (_label, lookup, warned) => {
      resubmitted()
      listenerNwcRequest.mockImplementation(async () => lookup())

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(attemptWrites()).toEqual([])
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.map(call => call[1] as string)
          .filter(event => event.includes('unknown_attempt'))
      ).toEqual(warned ? [`remote_wallet_forwarding.${warned}`] : [])
    })

    it('completes when the wallet proves it settled', async () => {
      const unknown = resubmitted()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUniqueOrThrow
      ).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      } as never)
      listenerNwcRequest.mockResolvedValue({
        state: 'settled',
        preimage,
        fees_paid: 25
      })

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(attemptWrites()).toEqual(['SUCCEEDED'])
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
    })

    it('completes when the resubmission itself settles', async () => {
      const unknown = resubmitted()
      listenerNwcPayment.mockResolvedValue({
        ok: true,
        requestId: 'request-1',
        preimage,
        feesPaidMsats: 25
      })
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUniqueOrThrow
      ).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      } as never)

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(attemptWrites()).toEqual(['SUCCEEDED'])
      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
    })

    it('retries once the wallet does not know the payment', async () => {
      const unknown = resubmitted()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue({ ...unknown, status: 'REJECTED' } as never)
      listenerNwcRequest.mockImplementation(async () => {
        throw new DriverRemoteError(
          'NWC wallet error (NOT_FOUND): no such invoice',
          { code: 'NOT_FOUND' }
        )
      })

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(attemptWrites()[0]).toBe('REJECTED')
      expect(requestDestinationInvoice).toHaveBeenCalled()
    })

    // A `not_started` row read from the journal is the listener's record for
    // this request id: it was never dispatched, so it is a rejection.
    it('treats a not_started journal row as a rejection', async () => {
      const unknown = resubmitted()
      getListenerNwcPayment.mockResolvedValue(notStarted)
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue({ ...unknown, status: 'REJECTED' } as never)
      listenerNwcRequest.mockImplementation(async () => refuses())

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(attemptWrites()[0]).toBe('REJECTED')
      expect(requestDestinationInvoice).toHaveBeenCalled()
    })
  })

  // The wallet rejected the payment itself and its answer does not contradict
  // that: waiting here would park the leg for good.
  it.each([
    [
      'the wallet does not know the payment',
      () => {
        throw new DriverRemoteError(
          'NWC wallet error (NOT_FOUND): no such invoice',
          { code: 'NOT_FOUND' }
        )
      }
    ],
    [
      'the wallet refuses the lookup',
      () => {
        throw new DriverRemoteError('NWC wallet error (RESTRICTED): no', {
          code: 'RESTRICTED'
        })
      }
    ],
    [
      'the wallet rejects the lookup without a code',
      () => {
        throw new DriverRemoteError('NWC wallet error: no such invoice')
      }
    ],
    [
      'the lookup returns the unpaid invoice itself',
      () => ({ type: 'incoming', state: 'pending', preimage })
    ],
    ['the wallet reports it failed', () => ({ state: 'failed', preimage })]
  ])('retries a rejected attempt when %s', async (_label, lookup) => {
    rejectedLeg()
    listenerNwcRequest.mockImplementation(async () => lookup())

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'UNKNOWN' })
      })
    )
    expect(requestDestinationInvoice).toHaveBeenCalled()
  })

  // The journal still says unknown and the invoice has expired: the same rule
  // decides whether the attempt is written off.
  describe('an expired attempt whose outcome is unknown', () => {
    const unknownExpired = () => {
      const unknown = attempt({ expiresAt: new Date(Date.now() - 60_000) })
      vi.mocked(
        prismaMock.remoteWalletForwardReceipt.findUnique
      ).mockResolvedValue(
        receipt({
          legs: [leg({ status: 'UNKNOWN', attempts: [unknown] })]
        }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'unknown',
        error: { code: 'outcome_unknown', message: 'still unknown' }
      })
      return unknown
    }
    const attemptWrites = () =>
      vi
        .mocked(prismaMock.remoteWalletForwardAttempt.updateMany)
        // Without the cleanup of a completed batch, which goes by invoice.
        .mock.calls.filter(([args]) => args.where?.id || args.where?.legId)
        .map(([args]) => (args.data as { status: string }).status)

    it.each([
      [
        'does not know the payment',
        () => {
          throw new DriverRemoteError(
            'NWC wallet error (NOT_FOUND): no such invoice',
            { code: 'NOT_FOUND' }
          )
        }
      ],
      ['reports it failed', () => ({ state: 'failed' })]
    ])('writes it off once the wallet %s', async (_label, lookup) => {
      const unknown = unknownExpired()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUnique
      ).mockResolvedValue({ ...unknown, status: 'EXPIRED' } as never)
      listenerNwcRequest.mockImplementation(async () => lookup())

      await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

      expect(
        attemptWrites()
          .filter(status => status !== 'REJECTED')
          .slice(0, 2)
      ).toEqual(['UNKNOWN', 'EXPIRED'])
      expect(requestDestinationInvoice).toHaveBeenCalled()
    })

    it.each([
      [
        'the bridge is down',
        () => {
          throw new ListenerUnavailableError('Listener bridge request failed')
        },
        'unknown_attempt_lookup_failed'
      ],
      [
        'the wallet is busy',
        () => {
          throw new DriverRemoteError('NWC wallet error (INTERNAL): busy', {
            code: 'INTERNAL'
          })
        },
        'unknown_attempt_lookup_failed'
      ],
      ['the payment is in flight', () => ({ state: 'pending' }), null],
      [
        'it settled without a valid preimage',
        () => ({ state: 'settled', preimage: '02'.repeat(32) }),
        'unknown_attempt_unproven'
      ],
      // The wallet answered, but not about this payment: it refuses the lookup
      // or cannot do one, or returns the unpaid invoice it issued itself.
      ...['RESTRICTED', 'NOT_IMPLEMENTED', 'OTHER', undefined].map(
        (code): [string, () => unknown, string] => [
          `the wallet answers the lookup with ${code ?? 'an error without a code'}`,
          () => {
            throw new DriverRemoteError(`NWC wallet error (${code}): no`, {
              code
            })
          },
          'unknown_attempt_unproven'
        ]
      ),
      [
        'the lookup returns the unpaid invoice itself',
        () => ({ type: 'incoming', state: 'pending' }),
        'unknown_attempt_unproven'
      ],
      [
        'the wallet only says the invoice expired',
        () => ({ type: 'outgoing', state: 'expired' }),
        'unknown_attempt_unproven'
      ]
    ])('keeps waiting while %s', async (_label, lookup, warned) => {
      unknownExpired()
      listenerNwcRequest.mockImplementation(async () => lookup())

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(attemptWrites()).toEqual(['UNKNOWN'])
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.map(call => call[1] as string)
          .filter(event => event.includes('unknown_attempt'))
      ).toEqual(warned ? [`remote_wallet_forwarding.${warned}`] : [])
    })

    it('completes when the wallet proves it settled', async () => {
      const unknown = unknownExpired()
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findUniqueOrThrow
      ).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(25)
      } as never)
      listenerNwcRequest.mockResolvedValue({
        state: 'settled',
        preimage,
        fees_paid: 25
      })

      const result = await reconcileRemoteWalletForwarding({
        workerId: 'worker-1'
      })

      expect(result.failed).toBe(0)
      expect(attemptWrites()).toEqual(['UNKNOWN', 'SUCCEEDED'])
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
    })
  })

  it('reports and blocks a receipt whose reconcile pass throws', async () => {
    const error = new Error('db unavailable')
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockRejectedValue(error)

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
    expect(reportError).toHaveBeenCalledWith(error, 'forwarding-reconcile')
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'BLOCKED',
          lastError: 'db unavailable'
        })
      })
    )
  })

  it('records a destination callback rejection on the leg without reporting it', async () => {
    requestDestinationInvoice.mockRejectedValue(
      new DestinationRejectedError('amount must be a whole sat amount')
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      leg({ lastError: 'amount must be a whole sat amount' })
    ] as never)

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
    expect(reportError).not.toHaveBeenCalled()
    expect(prismaMock.remoteWalletForwardAttempt.create).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
    // Status and batch membership are left alone so the next pass can retry.
    expect(prismaMock.remoteWalletForwardLeg.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['leg-1'] }, status: { not: 'SUCCEEDED' } },
      data: {
        lastError: 'amount must be a whole sat amount',
        nextRetryAt: expect.any(Date)
      }
    })
    expect(
      prismaMock.remoteWalletForwardReceipt.updateMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'receipt-1', leaseOwner: 'worker-1' },
        data: expect.objectContaining({
          status: 'BLOCKED',
          lastError: 'amount must be a whole sat amount',
          nextRetryAt: expect.any(Date)
        })
      })
    )
  })

  it('still reports a destination callback that fails without answering', async () => {
    const error = new Error('Destination callback returned HTTP 502')
    requestDestinationInvoice.mockRejectedValue(error)

    const result = await reconcileRemoteWalletForwarding({
      workerId: 'worker-1'
    })

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
    expect(reportError).toHaveBeenCalledWith(error, 'forwarding-reconcile')
  })

  it('never asks a destination for a sub-sat amount', async () => {
    const odd = leg({ requestedAmountMsats: BigInt(98_499) })
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(receipt({ legs: [odd] }) as never)
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      odd
    ] as never)
    listenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'pending',
      requestId: 'request-1'
    })

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats: 96_000 })
    )
    // The sub-sat remainder stays in the source wallet as routing reserve.
    expect(prismaMock.remoteWalletForwardAttempt.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ routingReserveMsats: BigInt(2_499) })
      })
    )
  })

  it('reports a settled batch that has no members left', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'PENDING',
            attempts: [attempt({ status: 'SUCCEEDED', preimage })]
          })
        ]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue(
      [] as never
    )

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(reportError).toHaveBeenCalledWith(
      'remote_wallet_forwarding.completed_batch_without_members',
      'forwarding-reconcile'
    )
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  it('reports and rejects a settled attempt with no provable preimage', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findUnique
    ).mockResolvedValue(
      receipt({
        legs: [
          leg({
            status: 'PENDING',
            attempts: [attempt({ status: 'SUCCEEDED', preimage: null })]
          })
        ]
      }) as never
    )
    vi.mocked(prismaMock.remoteWalletForwardLeg.findMany).mockResolvedValue([
      leg({ status: 'PENDING' })
    ] as never)

    await reconcileRemoteWalletForwarding({ workerId: 'worker-1' })

    expect(reportError).toHaveBeenCalledWith(
      'remote_wallet_forwarding.settled_attempt_preimage_invalid',
      'forwarding-reconcile'
    )
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })
})
