import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('node:crypto', async importActual => ({
  ...(await importActual<typeof import('node:crypto')>()),
  randomUUID: () => 'worker-from-claim'
}))

const {
  getProxySettlementConfig,
  getListenerConfig,
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  fetchDestinationMetadata,
  requestDestinationInvoice,
  emitEvent,
  reportError
} = vi.hoisted(() => ({
  getProxySettlementConfig: vi.fn(),
  getListenerConfig: vi.fn(),
  getListenerNwcPayment: vi.fn(),
  listenerNwcPayment: vi.fn(),
  listenerNwcRequest: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  emitEvent: vi.fn(),
  reportError: vi.fn()
}))

vi.mock('@/lib/proxy/config', () => ({ getProxySettlementConfig }))
vi.mock('@/lib/observability/report', () => ({ reportError }))
vi.mock('@/lib/listener-config', () => ({ getListenerConfig }))
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest
}))
vi.mock('@/lib/proxy/lnurl', () => ({
  fetchDestinationMetadata,
  requestDestinationInvoice
}))
vi.mock('@/lib/proxy/nostr', () => ({
  publishZapReceipt: vi.fn()
}))
vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: emitEvent }
}))
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: vi.fn() }
}))

import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { logger } from '@/lib/logger'
import { logActivity } from '@/lib/activity-log'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import { ListenerUnavailableError } from '@/lib/wallet/drivers/listener-transport'

const preimage = '01'.repeat(32)
const destinationHash = createHash('sha256')
  .update(Buffer.from(preimage, 'hex'))
  .digest('hex')

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'payment-1',
    invoiceId: 'invoice-1',
    username: 'alice',
    destination: 'bob@destination.example',
    blockedHosts: ['lawallet.example'],
    destinationMetadata: {},
    feeBps: 50,
    grossAmountMsats: BigInt(100_000),
    serviceFeeMsats: BigInt(500),
    destinationAmountMsats: BigInt(99_500),
    forwardedAmountMsats: null,
    routingFeeMsats: null,
    comment: null,
    zapRequest: null,
    zapRequestJson: null,
    status: 'FORWARDING',
    sourcePaidAt: new Date(),
    sourcePreimage: null,
    forwardedAt: null,
    receiptEventId: null,
    receiptPublishedAt: null,
    retryCount: 0,
    nextRetryAt: new Date(),
    lastError: null,
    leaseOwner: 'worker-from-claim',
    leaseExpiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
    invoice: {
      id: 'invoice-1',
      bolt11: 'lnbc1payer',
      paymentHash: 'f'.repeat(64),
      status: 'PAID',
      preimage: null,
      paidAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000)
    },
    attempts: [],
    ...overrides
  }
}

function attempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt-1',
    proxyPaymentId: 'payment-1',
    attemptNo: 1,
    bolt11: 'lnbc1destination',
    paymentHash: destinationHash,
    amountMsats: BigInt(99_500),
    expiresAt: new Date(Date.now() + 60_000),
    requestId: 'e'.repeat(64),
    status: 'PENDING',
    preimage: null,
    routingFeeMsats: null,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
    ...overrides
  }
}

describe('proxy reconciler', () => {
  beforeEach(() => {
    resetPrismaMock()
    vi.mocked(prismaMock.proxyForwardAttempt.findMany).mockResolvedValue([])
    vi.clearAllMocks()
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: 'payment-1' }])
    vi.mocked(prismaMock.proxyInvoiceIntent.deleteMany).mockResolvedValue({
      count: 0
    })
    vi.mocked(prismaMock.proxyServiceConfig.updateMany).mockResolvedValue({
      count: 1
    })
    vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
      count: 1
    })
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 1 })
    vi.mocked(prismaMock.proxyForwardAttempt.updateMany).mockResolvedValue({
      count: 1
    })
    getProxySettlementConfig.mockResolvedValue({
      row: { walletId: '__lawallet_proxy__' },
      connectionString: 'nwc',
      receiptPrivateKey: null
    })
    getListenerConfig.mockResolvedValue({
      enabled: true,
      url: 'http://listener',
      secret: 'secret'
    })
    // A rejected attempt is looked up before it is retried; by default the
    // wallet confirms it failed.
    listenerNwcRequest.mockResolvedValue({ state: 'failed' })
    getListenerNwcPayment.mockResolvedValue(null)
    fetchDestinationMetadata.mockResolvedValue({
      tag: 'payRequest',
      callback: 'https://destination.example/cb',
      minSendable: 1_000,
      maxSendable: 1_000_000,
      metadata: '[]'
    })
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1destination',
      paymentHash: destinationHash,
      amountMsats: 99_500,
      expiresAt: new Date(Date.now() + 60_000)
    })
    vi.mocked(prismaMock.proxyForwardAttempt.create).mockResolvedValue(
      attempt() as never
    )
  })

  it('does not call the destination callback before inbound settlement', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        status: 'BLOCKED',
        sourcePaidAt: null,
        invoice: {
          ...payment().invoice,
          status: 'PENDING',
          paidAt: null
        }
      }) as never
    )
    listenerNwcRequest.mockResolvedValue({ state: 'pending' })

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(0)
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  it('checks NWC before expiring a source invoice whose webhook was missed', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        status: 'PENDING_INBOUND',
        sourcePaidAt: null,
        invoice: {
          ...payment().invoice,
          status: 'PENDING',
          paidAt: null,
          expiresAt: new Date(Date.now() - 1_000)
        }
      }) as never
    )
    listenerNwcRequest.mockResolvedValue({
      state: 'settled',
      amount: 100_000
    })
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'e'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expect(listenerNwcRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        method: 'lookup_invoice',
        params: { payment_hash: 'f'.repeat(64) }
      })
    )
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
  })

  describe('a source invoice past its expiry', () => {
    const HOUR = 60 * 60 * 1000
    const expirable = (invoiceStatus = 'PENDING', expiredFor = 1_000) =>
      payment({
        status: 'PENDING_INBOUND',
        sourcePaidAt: null,
        invoice: {
          ...payment().invoice,
          status: invoiceStatus,
          paidAt: null,
          expiresAt: new Date(Date.now() - expiredFor)
        }
      }) as never
    const run = () => reconcileProxyPayments({ workerId: 'worker-from-claim' })
    const unknownInvoice = () =>
      new DriverRemoteError('not found', { code: 'NOT_FOUND' })
    const expiry = () =>
      vi
        .mocked(prismaMock.proxyPayment.updateMany)
        .mock.calls.find(([args]) => args.data.status === 'EXPIRED')

    it('expires only a payment nobody recorded as paid meanwhile', async () => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        expirable()
      )
      listenerNwcRequest.mockResolvedValue({ state: 'expired' })

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(expiry()?.[0].where).toEqual({
        id: 'payment-1',
        status: { in: ['PENDING_INBOUND', 'BLOCKED'] },
        sourcePaidAt: null
      })
    })

    it('keeps asking for a day about an invoice the wallet does not know', async () => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        expirable('PENDING', 23 * HOUR)
      )
      listenerNwcRequest.mockRejectedValue(unknownInvoice())

      expect((await run()).failed).toBe(1)
      expect(expiry()).toBeUndefined()
      expect(logActivity.fireAndForget).not.toHaveBeenCalled()
    })

    it('then expires it with a reason and a warning of its own', async () => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        expirable('PENDING', 25 * HOUR)
      )
      listenerNwcRequest.mockRejectedValue(unknownInvoice())

      expect((await run()).failed).toBe(0)
      expect(expiry()?.[0].data.lastError).toMatch(/does not know this invoice/)
      expect(logActivity.fireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'invoice.expired',
          level: 'WARN',
          metadata: expect.objectContaining({ proxyPaymentId: 'payment-1' })
        })
      )
    })

    it.each([
      ['refuses the credential', 'UNAUTHORIZED'],
      ['does not know the invoice', 'NOT_FOUND'],
      ['answers with another error', 'OTHER']
    ])(
      'expires a retried one again when the wallet %s',
      async (_case, code) => {
        vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
          expirable('EXPIRED')
        )
        listenerNwcRequest.mockRejectedValue(
          new DriverRemoteError('wallet said no', { code })
        )

        expect((await run()).failed).toBe(0)
        expect(expiry()?.[0].data.lastError).toContain('wallet said no')
      }
    )

    it('expires a retried one again when the listener does not answer', async () => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        expirable('EXPIRED')
      )
      listenerNwcRequest.mockRejectedValue(
        new ListenerUnavailableError('listener down')
      )

      expect((await run()).failed).toBe(0)
      expect(expiry()?.[0].data.lastError).toContain('listener down')
    })

    it.each([
      ['does not know the invoice', () => Promise.reject(unknownInvoice())],
      ['reports it unpaid', () => Promise.resolve({ state: 'expired' })]
    ])(
      'never forwards a paid one when the wallet %s',
      async (_case, answer) => {
        vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
          expirable('PAID')
        )
        listenerNwcRequest.mockImplementation(answer)

        expect((await run()).failed).toBe(1)
        expect(expiry()).toBeUndefined()
        expect(prismaMock.proxyPayment.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'BLOCKED',
              lastError: expect.stringMatching(/does not confirm/)
            })
          })
        )
        expect(requestDestinationInvoice).not.toHaveBeenCalled()
        expect(listenerNwcPayment).not.toHaveBeenCalled()
      }
    )

    it('stays open when the wallet cannot answer', async () => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        expirable()
      )
      listenerNwcRequest.mockRejectedValue(
        new ListenerUnavailableError('listener down')
      )

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.failed).toBe(1)
      expect(expiry()).toBeUndefined()
    })
  })

  it('completes a payment already sent for less than the shortfall now allowed', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        destinationAmountMsats: BigInt(19_900),
        attempts: [
          attempt({
            status: 'SUCCEEDED',
            amountMsats: BigInt(12_000),
            preimage
          })
        ]
      }) as never
    )

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  it('refuses to complete with an attempt above the destination amount', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [
          attempt({
            status: 'SUCCEEDED',
            amountMsats: BigInt(99_501),
            preimage
          })
        ]
      }) as never
    )

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.failed).toBe(1)
  })

  it('requests and pays the destination invoice only after source settlement', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment() as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'e'.repeat(64),
      preimage,
      feesPaidMsats: 123
    })

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expect(requestDestinationInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        amountMsats: 99_500,
        blockedHosts: ['lawallet.example']
      })
    )
    expect(listenerNwcPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        walletId: '__lawallet_proxy__',
        paymentHash: destinationHash,
        idempotencyScope: 'payment-1',
        attemptNo: 1,
        requestId: createHash('sha256')
          .update(`__lawallet_proxy__|${destinationHash}|payment-1|1`)
          .digest('hex')
      })
    )
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          forwardedAmountMsats: BigInt(99_500),
          routingFeeMsats: BigInt(123),
          status: 'COMPLETED'
        })
      })
    )
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'invoices:updated' })
    )
    // Claim, durable in-flight attempt, and completed outcome each broadcast.
    expect(emitEvent).toHaveBeenCalledTimes(3)
  })

  it('completes a destination invoice that rounds down by exactly 10 sats', async () => {
    const roundedDownMsats = 89_500
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment() as never
    )
    requestDestinationInvoice.mockResolvedValue({
      bolt11: 'lnbc1roundeddown',
      paymentHash: destinationHash,
      amountMsats: roundedDownMsats,
      expiresAt: new Date(Date.now() + 60_000)
    })
    vi.mocked(prismaMock.proxyForwardAttempt.create).mockResolvedValue(
      attempt({
        bolt11: 'lnbc1roundeddown',
        amountMsats: BigInt(roundedDownMsats)
      }) as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'e'.repeat(64),
      preimage,
      feesPaidMsats: 25
    })

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountMsats: BigInt(roundedDownMsats)
      })
    })
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMPLETED',
          forwardedAmountMsats: BigInt(roundedDownMsats)
        })
      })
    )
  })

  it('lets only one simultaneous worker claim and create the destination invoice', async () => {
    ;(prismaMock.$queryRaw as ReturnType<typeof vi.fn>).mockImplementation(
      async (...args: unknown[]) =>
        args.includes('worker-from-claim') ? [{ id: 'payment-1' }] : []
    )
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment() as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'e'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    const [first, second] = await Promise.all([
      reconcileProxyPayments({ workerId: 'worker-from-claim' }),
      reconcileProxyPayments({ workerId: 'other-worker' })
    ])

    expect(first.claimed + second.claimed).toBe(1)
    expect(requestDestinationInvoice).toHaveBeenCalledTimes(1)
    expect(listenerNwcPayment).toHaveBeenCalledTimes(1)
  })

  it('looks up an expired unknown payment before requesting a fresh invoice', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [
          attempt({
            status: 'UNKNOWN',
            expiresAt: new Date(Date.now() - 1_000)
          })
        ]
      }) as never
    )
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'unknown',
      requestId: 'e'.repeat(64),
      error: { code: 'outcome_unknown', message: 'still unknown' }
    })
    listenerNwcRequest.mockResolvedValue({ state: 'failed' })
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'c'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expect(listenerNwcRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        method: 'lookup_invoice',
        params: { payment_hash: destinationHash }
      })
    )
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
  })

  it('reuses an unexpired rejected invoice instead of requesting a new one', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [attempt({ status: 'REJECTED' })]
      }) as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'd'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        attemptNo: 2,
        bolt11: 'lnbc1destination',
        paymentHash: destinationHash,
        requestId: createHash('sha256')
          .update(`__lawallet_proxy__|${destinationHash}|payment-1|2`)
          .digest('hex')
      })
    })
  })

  describe('a rejected invoice accepted under a wider shortfall allowance', () => {
    const short = {
      status: 'REJECTED',
      amountMsats: BigInt(12_000),
      paymentHash: 'd'.repeat(64),
      bolt11: 'lnbc1short'
    }
    const paidBolt11 = async () => {
      listenerNwcPayment.mockResolvedValue({
        ok: true,
        status: 'succeeded',
        preimage,
        feesPaidMsats: 0
      })
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({
          destinationAmountMsats: BigInt(19_900),
          attempts: [attempt(short)]
        }) as never
      )
      await reconcileProxyPayments({ workerId: 'worker-from-claim' })
      return vi.mocked(prismaMock.proxyForwardAttempt.create).mock.calls[0][0]
        .data.bolt11
    }

    it('is replaced once every attempt on it is proven unpaid', async () => {
      // The default mock: the wallet reports that the payment failed.
      expect(await paidBolt11()).toBe('lnbc1destination')
    })

    it('is kept while one of them may have been paid', async () => {
      // "Not found" is enough to pay the same invoice again, not another one.
      listenerNwcRequest.mockRejectedValue(
        new DriverRemoteError('not found', { code: 'NOT_FOUND' })
      )

      expect(await paidBolt11()).toBe('lnbc1short')
    })
  })

  it('never reuses the previous invoice after the owner changes destination', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        destination: 'carol@new-destination.example',
        attempts: [
          attempt({
            status: 'REJECTED',
            errorCode: 'destination_changed',
            errorMessage: 'Superseded by carol@new-destination.example'
          })
        ]
      }) as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'd'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expect(fetchDestinationMetadata).toHaveBeenCalledWith(
      'carol@new-destination.example',
      { blockedHosts: ['lawallet.example'] }
    )
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ attemptNo: 2 })
    })
  })

  it('requests a fresh destination invoice only after the prior one expires', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [
          attempt({
            status: 'REJECTED',
            expiresAt: new Date(Date.now() - 1_000)
          })
        ]
      }) as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'c'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
  })

  const past = () => new Date(Date.now() - 1_000)
  const future = () => new Date(Date.now() + 60_000)
  const rejected = (overrides: Record<string, unknown> = {}) =>
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [
          attempt({
            status: 'REJECTED',
            errorCode: 'payment_failed',
            ...overrides
          })
        ]
      }) as never
    )
  const attemptWrites = () =>
    vi
      .mocked(prismaMock.proxyForwardAttempt.updateMany)
      .mock.calls.map(([args]) => args.data as Record<string, unknown>)
  const expectNothingPaid = () => {
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
    expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
  }
  const busyWallet = () => {
    throw new DriverRemoteError('NWC wallet error (RATE_LIMITED): slow', {
      code: 'RATE_LIMITED'
    })
  }
  const bridgeDown = () => {
    throw new ListenerUnavailableError('Listener bridge request failed')
  }
  const lookupTimeout = () => {
    throw new ListenerUnavailableError(
      'Listener bridge unavailable (timeout): no reply',
      { code: 'timeout' }
    )
  }
  const unknownToWallet = () => {
    throw new DriverRemoteError('NWC wallet error (NOT_FOUND): no invoice', {
      code: 'NOT_FOUND'
    })
  }
  // The wallet answered, but not about this payment: it refuses the lookup or
  // cannot do one, or returns the unpaid invoice it issued itself.
  const noEvidence: [string, () => unknown][] = [
    ...['RESTRICTED', 'NOT_IMPLEMENTED', 'OTHER'].map(
      (code): [string, () => unknown] => [
        `the wallet answers the lookup with ${code}`,
        () => {
          throw new DriverRemoteError(`NWC wallet error (${code}): no`, {
            code
          })
        }
      ]
    ),
    [
      'the wallet rejects the lookup without a code',
      () => {
        throw new DriverRemoteError('NWC wallet error: no such invoice')
      }
    ],
    [
      'the lookup returns the unpaid invoice itself',
      () => ({ type: 'incoming', state: 'pending', preimage })
    ]
  ]
  const warnings = () => vi.mocked(logger.warn).mock.calls.map(call => call[1])

  // Nothing here proves the money did not go out, so none of it may lead to a
  // second payment: not of the same invoice, and not of a fresh one once the
  // first has expired. The attempt goes back to UNKNOWN, which is what the
  // next pass and the recovery endpoints read.
  describe.each([
    ['a live', future],
    ['an expired', past]
  ])('a rejected attempt with %s invoice', (_label, expiresAt) => {
    it.each([
      ['is in flight', () => ({ state: 'pending' }), 'payment_in_flight', []],
      [
        'settled without a preimage',
        () => ({ state: 'settled' }),
        'payment_in_flight',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'settled with a preimage for another payment',
        () => ({ state: 'settled', preimage: '02'.repeat(32) }),
        'payment_in_flight',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'comes back without a state or a preimage',
        () => ({}),
        'payment_in_flight',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'comes back empty',
        () => undefined,
        'payment_in_flight',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'is a hold invoice the wallet issued itself, with the funds locked',
        () => ({ type: 'incoming', state: 'accepted' }),
        'payment_in_flight',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'only has its invoice reported as expired',
        () => ({ type: 'outgoing', state: 'expired' }),
        'payment_unproven',
        ['proxy.rejected_attempt_unproven']
      ],
      [
        'meets a busy wallet',
        busyWallet,
        'lookup_failed',
        ['proxy.rejected_attempt_lookup_failed']
      ],
      [
        'cannot be looked up',
        bridgeDown,
        'lookup_failed',
        ['proxy.rejected_attempt_lookup_failed']
      ],
      [
        'times out at the wallet',
        lookupTimeout,
        'lookup_failed',
        ['proxy.rejected_attempt_lookup_failed']
      ]
    ])(
      'waits instead of paying again when it %s',
      async (_case, lookup, code, warned) => {
        rejected({ expiresAt: expiresAt() })
        listenerNwcRequest.mockImplementation(async () => lookup())

        const result = await reconcileProxyPayments({
          workerId: 'worker-from-claim'
        })

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
        expect(listenerNwcRequest).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            method: 'lookup_invoice',
            params: { payment_hash: destinationHash }
          })
        )
        expectNothingPaid()
        expect(attemptWrites()).toEqual([
          expect.objectContaining({
            status: 'UNKNOWN',
            errorCode: code,
            resolvedAt: null
          })
        ])
        expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: 'FORWARDING' })
          })
        )
        expect(warnings()).toEqual(warned)
      }
    )

    it.each([
      ['with a settled state', { state: 'settled' }],
      ['through the preimage alone', {}]
    ])(
      'completes instead of paying twice when it actually settled, reported %s',
      async (_case, reported) => {
        rejected({ expiresAt: expiresAt() })
        listenerNwcRequest.mockResolvedValue({
          preimage,
          fees_paid: 25,
          ...reported
        })

        const result = await reconcileProxyPayments({
          workerId: 'worker-from-claim'
        })

        expect(result.completed).toBe(1)
        expectNothingPaid()
        expect(attemptWrites()).toEqual([
          expect.objectContaining({ status: 'SUCCEEDED', preimage })
        ])
        expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'COMPLETED',
              forwardedAmountMsats: BigInt(99_500),
              routingFeeMsats: BigInt(25)
            })
          })
        )
      }
    )

    // The wallet rejected the payment itself and its answer does not
    // contradict that: waiting here would park the payment for good.
    it.each([
      ['the wallet does not know the payment', unknownToWallet],
      ...noEvidence,
      ['the wallet reports it failed', () => ({ state: 'failed', preimage })],
      [
        'the lookup returns the expired invoice itself',
        () => ({ type: 'incoming', state: 'expired' })
      ]
    ])('pays again when %s', async (_case, lookup) => {
      rejected({ expiresAt: expiresAt() })
      listenerNwcRequest.mockImplementation(async () => lookup())
      listenerNwcPayment.mockResolvedValue({
        ok: true,
        status: 'succeeded',
        requestId: 'd'.repeat(64),
        preimage,
        feesPaidMsats: 0
      })

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ attemptNo: 2 })
      })
      const expired = expiresAt() <= new Date()
      // A fresh invoice only once the rejected one has expired.
      expect(requestDestinationInvoice).toHaveBeenCalledTimes(expired ? 1 : 0)
      expect(
        attemptWrites()
          // A failure the wallet reports is recorded first.
          .filter(write => write.errorCode !== 'payment_failed_confirmed')
          .map(write => write.status)
      ).toEqual(expired ? ['EXPIRED', 'SUCCEEDED'] : ['SUCCEEDED'])
    })
  })

  const paysNext = () =>
    listenerNwcPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: 'd'.repeat(64),
      preimage,
      feesPaidMsats: 0
    })

  // Once the invoice expires the wallet may only say so, whatever became of the
  // payment. The rejection then stands on what is already known about it.
  it.each([
    'INSUFFICIENT_BALANCE',
    'payment_failed_confirmed',
    'destination_changed_confirmed'
  ])(
    'pays again after a rejection with %s when the invoice is reported expired',
    async errorCode => {
      rejected({ errorCode, expiresAt: past() })
      listenerNwcRequest.mockResolvedValue({ state: 'expired' })
      paysNext()

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    }
  )

  it.each([
    ['payment_failed', 'payment_failed_confirmed'],
    ['destination_changed', 'destination_changed_confirmed']
  ])(
    'records on a %s attempt that the wallet reported it failed',
    async (errorCode, recorded) => {
      rejected({ errorCode })
      listenerNwcRequest.mockResolvedValue({ state: 'failed' })
      paysNext()

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(attemptWrites()[0]).toMatchObject({ errorCode: recorded })
    }
  )

  it.each([
    ['PAYMENT_FAILED', { state: 'failed' }, 'payment_failed_confirmed', 1],
    ['PAYMENT_FAILED', { state: 'pending' }, 'PAYMENT_FAILED', 1],
    ['INSUFFICIENT_BALANCE', { state: 'failed' }, 'INSUFFICIENT_BALANCE', 0]
  ])(
    'checks a fresh %s rejection with the wallet at once, which answers %o',
    async (walletErrorCode, lookup, stored, lookups) => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment() as never
      )
      listenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: 'e'.repeat(64),
        error: { code: 'wallet_error', message: 'no', walletErrorCode }
      })
      listenerNwcRequest.mockResolvedValue(lookup)

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(listenerNwcRequest).toHaveBeenCalledTimes(lookups)
      expect(attemptWrites().at(-1)).toMatchObject({
        status: 'REJECTED',
        errorCode: stored
      })
    }
  )

  it('completes when the lookup after a fresh rejection finds the payment settled', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment() as never
    )
    listenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'e'.repeat(64),
      error: {
        code: 'wallet_error',
        message: 'no',
        walletErrorCode: 'PAYMENT_FAILED'
      }
    })
    listenerNwcRequest.mockResolvedValue({
      state: 'settled',
      preimage,
      fees_paid: 25
    })

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expect(listenerNwcPayment).toHaveBeenCalledOnce()
    expect(attemptWrites().at(-1)).toMatchObject({
      status: 'SUCCEEDED',
      preimage
    })
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMPLETED',
          routingFeeMsats: BigInt(25)
        })
      })
    )
  })

  // The invoice can still be paid, so only a settlement or a failure the wallet
  // reports ends the wait. The failure is recorded while it still says so.
  describe('an unknown attempt with a live invoice', () => {
    const unknown = (status = 'unknown') => {
      const latest = attempt({ status: 'UNKNOWN' })
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [latest] }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status,
        requestId: 'e'.repeat(64),
        error: { code: 'outcome_unknown', message: 'still unknown' }
      })
      return latest
    }

    it.each([
      ['is in flight', () => ({ state: 'pending' })],
      ['is not known to the wallet yet', unknownToWallet],
      ['is reported expired', () => ({ state: 'expired' })],
      ['cannot be looked up', bridgeDown]
    ])('keeps waiting while the payment %s', async (_case, lookup) => {
      unknown()
      listenerNwcRequest.mockImplementation(async () => lookup())

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(listenerNwcRequest).toHaveBeenCalledOnce()
      expectNothingPaid()
      expect(attemptWrites().map(write => write.status)).toEqual(['UNKNOWN'])
    })

    it('does not ask while the listener still waits for the wallet', async () => {
      unknown('pending')

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expectNothingPaid()
    })

    it('does not take the failure of an earlier attempt on the same invoice for its own', async () => {
      unknown()
      listenerNwcRequest.mockResolvedValue({ state: 'failed' })
      vi.mocked(prismaMock.proxyForwardAttempt.findMany).mockResolvedValue([
        attempt({
          id: 'earlier',
          status: 'REJECTED',
          errorCode: 'payment_failed_confirmed',
          createdAt: past()
        })
      ] as never)

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expectNothingPaid()
      expect(attemptWrites().map(write => write.status)).toEqual(['UNKNOWN'])
    })

    it('retries the same invoice once the wallet reports it failed', async () => {
      const latest = unknown()
      listenerNwcRequest.mockResolvedValue({ state: 'failed' })
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue({
        ...latest,
        status: 'REJECTED',
        errorCode: 'payment_failed_confirmed'
      } as never)
      paysNext()

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expect(attemptWrites()[1]).toMatchObject({
        status: 'REJECTED',
        errorCode: 'payment_failed_confirmed'
      })
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
    })
  })

  it('keeps waiting for an unknown payment whose invoice is only reported expired', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [attempt({ status: 'UNKNOWN', expiresAt: past() })]
      }) as never
    )
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'unknown',
      requestId: 'e'.repeat(64)
    })
    listenerNwcRequest.mockResolvedValue({ type: 'outgoing', state: 'expired' })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expectNothingPaid()
    expect(attemptWrites().map(write => write.status)).toEqual(['UNKNOWN'])
    expect(warnings()).toEqual(['proxy.unknown_attempt_unproven'])
  })

  // The owner already re-pointed this payment, so the marker on the attempt
  // has to survive the wait: it stays REJECTED and is asked about again.
  it.each([
    ['is in flight', () => ({ state: 'pending' })],
    ['cannot be looked up', bridgeDown]
  ])(
    'holds the new destination while a superseded attempt %s',
    async (_case, lookup) => {
      rejected({ errorCode: 'destination_changed' })
      listenerNwcRequest.mockImplementation(async () => lookup())

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expectNothingPaid()
      expect(fetchDestinationMetadata).not.toHaveBeenCalled()
      expect(attemptWrites()).toEqual([])
      expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'FORWARDING' })
        })
      )
    }
  )

  it('completes a superseded attempt that settled instead of paying the new destination', async () => {
    rejected({ errorCode: 'destination_changed' })
    listenerNwcRequest.mockResolvedValue({ state: 'settled', preimage })

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expectNothingPaid()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ proxyForwardAttemptId: 'attempt-1' }),
      'proxy.rejected_attempt_actually_settled'
    )
  })

  // The pass after a wait: the journal still says rejected, so the attempt is
  // re-read from there and the wallet is asked again before anything is paid.
  it('re-checks a waiting attempt on the next pass instead of retrying it', async () => {
    const waiting = attempt({
      status: 'UNKNOWN',
      errorCode: 'payment_in_flight',
      expiresAt: past()
    })
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({ attempts: [waiting] }) as never
    )
    getListenerNwcPayment.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'e'.repeat(64),
      error: { code: 'wallet_error', message: 'payment failed' }
    })
    vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue({
      ...waiting,
      status: 'REJECTED',
      errorCode: 'wallet_error'
    } as never)
    listenerNwcRequest.mockResolvedValue({ state: 'pending' })

    await reconcileProxyPayments({ workerId: 'worker-from-claim' })

    expectNothingPaid()
    expect(attemptWrites().map(write => write.status)).toEqual([
      'REJECTED',
      'UNKNOWN'
    ])
  })

  // The journal says rejected, but the settlement webhook marked the attempt
  // SUCCEEDED before it was re-read: the rejection write matched nothing, and
  // the attempt must be finished, never paid again.
  it.each([
    ['a live invoice', future],
    ['an expired invoice', past]
  ])(
    'finishes an attempt the webhook settled mid-pass, with %s',
    async (_case, expiresAt) => {
      const unknown = attempt({ status: 'UNKNOWN', expiresAt: expiresAt() })
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [unknown] }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: 'e'.repeat(64),
        error: { code: 'wallet_error', message: 'payment failed' }
      })
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(0)
      } as never)

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expect(listenerNwcPayment).not.toHaveBeenCalled()
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
    }
  )

  // The wallet ruled the rejected attempt out and a fresh invoice was
  // requested; the settlement landed meanwhile. Nothing is paid again.
  it('finishes instead of paying when an attempt settles before the next one is created', async () => {
    const rejected = attempt({ status: 'REJECTED', expiresAt: past() })
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({ attempts: [rejected] }) as never
    )
    vi.mocked(prismaMock.proxyForwardAttempt.findFirst)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...rejected,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(0)
      } as never)

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result.completed).toBe(1)
    expect(requestDestinationInvoice).toHaveBeenCalledOnce()
    expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
    expect(listenerNwcPayment).not.toHaveBeenCalled()
  })

  // `not_started` only says this submission was not dispatched. With the
  // journal out of reach an earlier one may have been, so the outcome is
  // unknown: the attempt stays as it is until the wallet rules the payment out.
  describe('an attempt the listener reports as not started', () => {
    const notStarted = (expiresAt: Date) => {
      const pending = attempt({ expiresAt })
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [pending] }) as never
      )
      listenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'not_started',
        requestId: 'e'.repeat(64),
        error: { code: 'wallet_not_ready', message: 'Listener circuit is open' }
      })
      // The re-read returns the attempt as the reconciler last wrote it.
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockImplementation(
        (async () => ({ ...pending, ...attemptWrites().at(-1) })) as never
      )
    }

    it.each([
      ['the bridge is down', bridgeDown],
      ['the payment is in flight', () => ({ state: 'pending' })]
    ])('waits past its expiry while %s', async (_case, lookup) => {
      notStarted(past())
      listenerNwcRequest.mockImplementation(async () => lookup())

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      expect(attemptWrites()).toEqual([])
    })

    it('completes when the wallet proves it settled', async () => {
      notStarted(future())
      listenerNwcRequest.mockResolvedValue({ state: 'settled', preimage })

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
      expect(attemptWrites()).toEqual([
        expect.objectContaining({ status: 'SUCCEEDED', preimage })
      ])
    })

    it('asks the wallet about a resubmission rejected without any detail', async () => {
      notStarted(future())
      listenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: 'e'.repeat(64)
      })
      listenerNwcRequest.mockResolvedValue({ state: 'pending' })

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
      expect(attemptWrites()).toEqual([
        expect.objectContaining({
          status: 'REJECTED',
          errorCode: 'rejected',
          errorMessage: null
        }),
        expect.objectContaining({ status: 'UNKNOWN' })
      ])
    })

    it('rotates to a new attempt for the same invoice once the wallet rules it out', async () => {
      notStarted(future())
      listenerNwcRequest.mockImplementation(async () => unknownToWallet())

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          attemptNo: 2,
          bolt11: 'lnbc1destination'
        })
      })
      expect(attemptWrites()[0]).toEqual(
        expect.objectContaining({
          status: 'REJECTED',
          errorCode: 'wallet_not_ready'
        })
      )
    })

    // Not a wallet rejection: an answer that is not about this payment leaves
    // the outcome unknown, whether or not the invoice is still live.
    describe.each([
      ['a live', future],
      ['an expired', past]
    ])('with %s invoice', (_label, expiresAt) => {
      it.each(noEvidence)('waits when %s', async (_case, lookup) => {
        notStarted(expiresAt())
        listenerNwcRequest.mockImplementation(async () => lookup())

        const result = await reconcileProxyPayments({
          workerId: 'worker-from-claim'
        })

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
        expect(requestDestinationInvoice).not.toHaveBeenCalled()
        expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
        expect(listenerNwcPayment).toHaveBeenCalledOnce()
        expect(attemptWrites()).toEqual([])
        expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: 'FORWARDING' })
          })
        )
        expect(warnings()).toEqual(['proxy.unknown_attempt_unproven'])
      })
    })

    it('pays again when the wallet itself rejected the resubmission and refuses the lookup', async () => {
      notStarted(future())
      listenerNwcPayment
        .mockResolvedValueOnce({
          ok: false,
          status: 'rejected',
          requestId: 'e'.repeat(64),
          error: { code: 'wallet_error', message: 'payment failed' }
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 'succeeded',
          requestId: 'd'.repeat(64),
          preimage,
          feesPaidMsats: 0
        })
      listenerNwcRequest.mockImplementation(async () => noEvidence[0][1]())

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(prismaMock.proxyForwardAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ attemptNo: 2 })
      })
      expect(attemptWrites()[0]).toEqual(
        expect.objectContaining({
          status: 'REJECTED',
          errorCode: 'wallet_error'
        })
      )
    })
  })

  // The journal still says pending or unknown and the invoice has expired.
  describe('an expired attempt whose outcome is unknown', () => {
    const unknownExpired = () => {
      const unknown = attempt({ status: 'UNKNOWN', expiresAt: past() })
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [unknown] }) as never
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'unknown',
        requestId: 'e'.repeat(64),
        error: { code: 'outcome_unknown', message: 'still unknown' }
      })
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue(
        unknown as never
      )
      return unknown
    }

    it.each([
      ['the bridge is down', bridgeDown, 'proxy.unknown_attempt_lookup_failed'],
      ['the wallet is busy', busyWallet, 'proxy.unknown_attempt_lookup_failed'],
      ['the payment is in flight', () => ({ state: 'pending' }), null],
      [
        'it settled without a preimage',
        () => ({ state: 'settled' }),
        'proxy.unknown_attempt_unproven'
      ],
      ...noEvidence.map(([label, lookup]): [string, () => unknown, string] => [
        label,
        lookup,
        'proxy.unknown_attempt_unproven'
      ])
    ])(
      'keeps waiting instead of requesting a fresh invoice while %s',
      async (_case, lookup, warned) => {
        unknownExpired()
        listenerNwcRequest.mockImplementation(async () => lookup())

        const result = await reconcileProxyPayments({
          workerId: 'worker-from-claim'
        })

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
        expectNothingPaid()
        expect(attemptWrites().map(write => write.status)).toEqual(['UNKNOWN'])
        expect(warnings()).toEqual(warned ? [warned] : [])
      }
    )

    // The journal has no record, and the resubmission cannot say either.
    it('keeps waiting when a resubmission comes back unknown and the wallet refuses the lookup', async () => {
      unknownExpired()
      getListenerNwcPayment.mockResolvedValue(null)
      listenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'unknown',
        requestId: 'e'.repeat(64),
        error: { code: 'outcome_unknown', message: 'still unknown' }
      })
      listenerNwcRequest.mockImplementation(async () => noEvidence[0][1]())

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
      expect(attemptWrites().map(write => write.status)).toEqual(['UNKNOWN'])
      expect(warnings()).toEqual(['proxy.unknown_attempt_unproven'])
    })

    it('completes when the wallet proves it settled', async () => {
      const unknown = unknownExpired()
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue({
        ...unknown,
        status: 'SUCCEEDED',
        preimage,
        routingFeeMsats: BigInt(7)
      } as never)
      listenerNwcRequest.mockResolvedValue({
        state: 'settled',
        preimage,
        fees_paid: 7
      })

      const result = await reconcileProxyPayments({
        workerId: 'worker-from-claim'
      })

      expect(result.completed).toBe(1)
      expectNothingPaid()
    })

    it.each([
      ['does not know the payment', unknownToWallet],
      ['reports it failed', () => ({ state: 'failed' })]
    ])('requests a fresh invoice once the wallet %s', async (_case, lookup) => {
      unknownExpired()
      listenerNwcRequest.mockImplementation(async () => lookup())
      listenerNwcPayment.mockResolvedValue({
        ok: true,
        status: 'succeeded',
        requestId: 'c'.repeat(64),
        preimage,
        feesPaidMsats: 0
      })

      await reconcileProxyPayments({ workerId: 'worker-from-claim' })

      expect(requestDestinationInvoice).toHaveBeenCalledOnce()
      expect(
        attemptWrites()
          .map(write => write.status)
          .filter(status => status !== 'REJECTED')
      ).toEqual(['UNKNOWN', 'EXPIRED', 'SUCCEEDED'])
    })
  })

  it('reports and blocks a payment whose reconcile pass throws', async () => {
    getProxySettlementConfig.mockResolvedValue(null)

    const result = await reconcileProxyPayments({
      workerId: 'worker-from-claim'
    })

    expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
    expect(reportError).toHaveBeenCalledWith(
      new Error('LUD-16 proxy is disabled or unconfigured'),
      'proxy-reconcile'
    )
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'BLOCKED' })
      })
    )
  })
})
