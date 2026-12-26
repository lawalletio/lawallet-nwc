import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const {
  getProxySettlementConfig,
  getListenerConfig,
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  fetchDestinationMetadata,
  requestDestinationInvoice,
  resolveLocalDestination,
  publishZapReceipt
} = vi.hoisted(() => ({
  getProxySettlementConfig: vi.fn(),
  getListenerConfig: vi.fn(),
  getListenerNwcPayment: vi.fn(),
  listenerNwcPayment: vi.fn(),
  listenerNwcRequest: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  resolveLocalDestination: vi.fn(),
  publishZapReceipt: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/proxy/config', () => ({
  getProxySettlementConfig,
  holdProxyWallet: async () => true
}))
vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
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
vi.mock('@/lib/proxy/local-destination', () => ({ resolveLocalDestination }))
vi.mock('@/lib/proxy/nostr', () => ({ publishZapReceipt }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))

import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { FORWARD_HOP_LIMIT_ERROR } from '@/lib/proxy/forward-hops'

const WORKER = 'worker-1'
const sha256 = (hex: string) =>
  createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex')

const preimage = '01'.repeat(32)
const destinationHash = sha256(preimage)
const sourcePreimage = '03'.repeat(32)
const sourceHash = sha256(sourcePreimage)
const past = () => new Date(Date.now() - 1_000)
const future = () => new Date(Date.now() + 60_000)

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'invoice-1',
    bolt11: 'lnbc1payer',
    paymentHash: sourceHash,
    status: 'PAID',
    preimage: null,
    paidAt: new Date(),
    expiresAt: future(),
    ...overrides
  }
}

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
    leaseOwner: WORKER,
    leaseExpiresAt: future(),
    createdAt: new Date(),
    updatedAt: new Date(),
    invoice: invoice(),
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
    expiresAt: future(),
    requestId: 'e'.repeat(64),
    status: 'PENDING',
    preimage: null,
    routingFeeMsats: null,
    errorCode: null,
    errorMessage: null,
    unpaidProof: null,
    inDoubt: false,
    walletRecordAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
    ...overrides
  }
}

const settledAttempt = (overrides: Record<string, unknown> = {}) =>
  attempt({ status: 'SUCCEEDED', preimage, ...overrides })

const walletPaid = (feesPaidMsats = 0) => ({
  ok: true,
  status: 'succeeded',
  requestId: 'e'.repeat(64),
  preimage,
  feesPaidMsats
})

function load(row: ReturnType<typeof payment> | null) {
  vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(row as never)
}

const run = () => reconcileProxyPayments({ workerId: WORKER })

/** Every state the proxy payment row was moved to, in order. */
const paymentWrites = () =>
  vi
    .mocked(prismaMock.proxyPayment.updateMany)
    .mock.calls.map(([args]) => args.data as Record<string, unknown>)

/** Every state a forward attempt row was moved to, in order. */
const attemptWrites = () =>
  vi
    .mocked(prismaMock.proxyForwardAttempt.updateMany)
    .mock.calls.map(([args]) => args.data as Record<string, unknown>)
    // The mark that a submission leaves says nothing about its outcome.
    .filter(data => Object.keys(data).join() !== 'updatedAt')

function expectNoNewPayment() {
  expect(requestDestinationInvoice).not.toHaveBeenCalled()
  expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
  expect(listenerNwcPayment).not.toHaveBeenCalled()
}

function expectBlocked(message: string) {
  expect(paymentWrites().at(-1)).toMatchObject({
    status: 'BLOCKED',
    lastError: message,
    leaseOwner: null,
    retryCount: { increment: 1 }
  })
  expect(paymentWrites()).not.toContainEqual(
    expect.objectContaining({ status: 'COMPLETED' })
  )
}

function expectReleasedToWait() {
  const released = paymentWrites().at(-1)
  expect(released).toMatchObject({ status: 'FORWARDING', leaseOwner: null })
  expect((released?.nextRetryAt as Date).getTime()).toBeGreaterThan(Date.now())
}

describe('proxy reconciler error paths', () => {
  beforeEach(() => {
    resetPrismaMock()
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
    vi.mocked(prismaMock.proxyForwardAttempt.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.proxyForwardAttempt.create).mockResolvedValue(
      attempt() as never
    )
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
    getListenerNwcPayment.mockResolvedValue(null)
    listenerNwcRequest.mockResolvedValue({ state: 'failed' })
    resolveLocalDestination.mockResolvedValue(null)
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
      expiresAt: future()
    })
  })

  describe('a claim this worker does not own', () => {
    it.each([
      ['is leased by another worker', payment({ leaseOwner: 'worker-2' })],
      ['was deleted after the claim', null]
    ])('touches nothing when the payment %s', async (_case, row) => {
      load(row)

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expectNoNewPayment()
      expect(getListenerNwcPayment).not.toHaveBeenCalled()
      expect(paymentWrites()).toEqual([])
      expect(attemptWrites()).toEqual([])
    })

    it('does not publish a zap receipt or report completion once the lease is lost', async () => {
      load(
        payment({
          zapRequest: { kind: 9734, tags: [] },
          zapRequestJson: '{}',
          attempts: [settledAttempt()]
        })
      )
      // The conditional write on `leaseOwner` matches no row.
      vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
        count: 0
      })

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expect(publishZapReceipt).not.toHaveBeenCalled()
      expectNoNewPayment()
    })
  })

  describe('an attempt that already settled', () => {
    it('finishes from the settled attempt without asking the wallet to pay', async () => {
      load(
        payment({ attempts: [settledAttempt({ routingFeeMsats: BigInt(7) })] })
      )

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 1, failed: 0 })
      expectNoNewPayment()
      expect(getListenerNwcPayment).not.toHaveBeenCalled()
      expect(paymentWrites()).toEqual([
        expect.objectContaining({
          status: 'COMPLETED',
          forwardedAmountMsats: BigInt(99_500),
          routingFeeMsats: BigInt(7),
          leaseOwner: null,
          lastError: null
        })
      ])
    })

    it('finishes from an earlier settled attempt when a later one was rejected', async () => {
      load(
        payment({
          attempts: [
            attempt({ id: 'attempt-2', attemptNo: 2, status: 'REJECTED' })
          ]
        })
      )
      vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue(
        settledAttempt() as never
      )

      const result = await run()

      expect(result.completed).toBe(1)
      expectNoNewPayment()
      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expect(attemptWrites()).toEqual([])
    })

    it('finishes an attempt the listener journal has settled, without submitting it again', async () => {
      load(payment({ attempts: [attempt({ status: 'UNKNOWN' })] }))
      getListenerNwcPayment.mockResolvedValue(walletPaid(42))
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue(
        settledAttempt({ routingFeeMsats: BigInt(42) }) as never
      )

      const result = await run()

      expect(result.completed).toBe(1)
      expectNoNewPayment()
      expect(attemptWrites()).toEqual([
        expect.objectContaining({
          status: 'SUCCEEDED',
          preimage,
          routingFeeMsats: BigInt(42),
          errorCode: null
        })
      ])
      expect(paymentWrites().at(-1)).toMatchObject({
        status: 'COMPLETED',
        routingFeeMsats: BigInt(42)
      })
    })

    it('joins the journal with the same request id after a crash instead of creating another attempt', async () => {
      load(payment({ attempts: [attempt()] }))
      listenerNwcPayment.mockResolvedValue(walletPaid())
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue(
        settledAttempt() as never
      )

      const result = await run()

      expect(result.completed).toBe(1)
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      expect(listenerNwcPayment).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          requestId: 'e'.repeat(64),
          invoice: 'lnbc1destination',
          paymentHash: destinationHash,
          attemptNo: 1
        })
      )
      expect(requestDestinationInvoice).not.toHaveBeenCalled()
      expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
    })

    it('blocks instead of paying when the settled attempt cannot be read back', async () => {
      load(payment({ attempts: [attempt()] }))
      getListenerNwcPayment.mockResolvedValue(walletPaid())
      vi.mocked(prismaMock.proxyForwardAttempt.findUnique).mockResolvedValue(
        null
      )

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
      expectNoNewPayment()
      expectBlocked('Settled proxy attempt disappeared')
    })
  })

  describe('an outcome the wallet has not given yet', () => {
    it.each([
      ['pending', 'PENDING'],
      ['unknown', 'UNKNOWN']
    ])(
      'pays once and leaves the attempt open when the first payment comes back %s',
      async (status, stored) => {
        load(payment())
        listenerNwcPayment.mockResolvedValue({
          ok: false,
          status,
          requestId: 'e'.repeat(64)
        })

        const result = await run()

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
        expect(listenerNwcPayment).toHaveBeenCalledOnce()
        expect(attemptWrites()).toEqual([
          { status: stored, errorCode: status, errorMessage: null }
        ])
        expectReleasedToWait()
      }
    )

    it.each([
      ['the journal reports it pending', 'journal', 'pending', 'PENDING'],
      ['its resubmission comes back pending', 'submit', 'pending', 'PENDING'],
      ['its resubmission comes back unknown', 'submit', 'unknown', 'UNKNOWN']
    ])(
      'waits on a live attempt without a new invoice when %s',
      async (_case, source, status, stored) => {
        load(payment({ attempts: [attempt()] }))
        const answer = { ok: false, status, requestId: 'e'.repeat(64) }
        if (source === 'journal')
          getListenerNwcPayment.mockResolvedValue(answer)
        else listenerNwcPayment.mockResolvedValue(answer)
        listenerNwcRequest.mockResolvedValue({ state: 'pending' })

        const result = await run()

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
        // `pending` is still with the listener. `unknown` is not, so only the
        // wallet can say.
        expect(listenerNwcRequest).toHaveBeenCalledTimes(
          status === 'unknown' ? 1 : 0
        )
        expect(requestDestinationInvoice).not.toHaveBeenCalled()
        expect(prismaMock.proxyForwardAttempt.create).not.toHaveBeenCalled()
        expect(listenerNwcPayment).toHaveBeenCalledTimes(
          source === 'journal' ? 0 : 1
        )
        expect(attemptWrites()).toEqual([
          { status: stored, errorCode: status, errorMessage: null },
          // The wallet has it.
          ...(status === 'unknown' ? [{ inDoubt: true }] : [])
        ])
        expectReleasedToWait()
      }
    )

    it('keeps waiting on an expired unknown attempt when the proxy credential is gone', async () => {
      load(
        payment({
          attempts: [attempt({ status: 'UNKNOWN', expiresAt: past() })]
        })
      )
      getListenerNwcPayment.mockResolvedValue({
        ok: false,
        status: 'unknown',
        requestId: 'e'.repeat(64)
      })
      // Readable when the pass starts, removed before the wallet can be asked.
      getProxySettlementConfig.mockResolvedValueOnce({
        row: { walletId: '__lawallet_proxy__' },
        connectionString: 'nwc',
        receiptPrivateKey: null
      })
      getProxySettlementConfig.mockResolvedValue(null)

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expect(listenerNwcRequest).not.toHaveBeenCalled()
      expectNoNewPayment()
      expect(attemptWrites()).not.toContainEqual(
        expect.objectContaining({ status: 'EXPIRED' })
      )
      expectReleasedToWait()
    })
  })

  describe('a settlement that cannot be trusted', () => {
    it('refuses a preimage that does not match the destination invoice', async () => {
      load(payment())
      listenerNwcPayment.mockResolvedValue({
        ...walletPaid(),
        preimage: '02'.repeat(32)
      })

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
      expect(attemptWrites()).toEqual([])
      expectBlocked('Destination payment preimage does not match payment hash')
    })

    it.each([
      [
        'paid more than the destination amount',
        settledAttempt({ amountMsats: BigInt(99_501) })
      ],
      ['has no preimage', settledAttempt({ preimage: null })]
    ])(
      'blocks instead of completing a settled attempt that %s',
      async (_case, settled) => {
        load(payment({ attempts: [settled] }))

        const result = await run()

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
        expectNoNewPayment()
        expectBlocked('Proxy completion invariants are not satisfied')
      }
    )
  })

  describe('a destination that cannot take the forward', () => {
    it.each([
      ['raised its minimum above', { minSendable: 99_501 }],
      ['lowered its maximum below', { maxSendable: 99_499 }]
    ])(
      'blocks without asking for an invoice when the destination %s the forwarded amount',
      async (_case, range) => {
        load(payment())
        fetchDestinationMetadata.mockResolvedValue({
          tag: 'payRequest',
          callback: 'https://destination.example/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000,
          metadata: '[]',
          ...range
        })

        const result = await run()

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
        expectNoNewPayment()
        expectBlocked('Destination no longer accepts the forwarded amount')
      }
    )

    it('stops a payment that already crossed this instance the maximum number of times', async () => {
      load(payment({ destination: 'bob@lawallet.example' }))
      resolveLocalDestination.mockResolvedValue({
        username: 'bob',
        origin: 'http://127.0.0.1:3000'
      })
      vi.mocked(prismaMock.forwardingHop.findUnique).mockResolvedValue({
        depth: 3
      } as never)

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
      expect(fetchDestinationMetadata).not.toHaveBeenCalled()
      expectNoNewPayment()
      expectBlocked(FORWARD_HOP_LIMIT_ERROR)
    })

    it('counts one more hop on the invoice it pays to a destination on this instance', async () => {
      load(payment({ destination: 'bob@lawallet.example' }))
      resolveLocalDestination.mockResolvedValue({
        username: 'bob',
        origin: 'http://127.0.0.1:3000'
      })
      vi.mocked(prismaMock.forwardingHop.findUnique).mockResolvedValue({
        depth: 1
      } as never)
      listenerNwcPayment.mockResolvedValue(walletPaid())

      const result = await run()

      expect(result.completed).toBe(1)
      expect(prismaMock.forwardingHop.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { paymentHash: destinationHash, depth: 2 }
        })
      )
    })
  })

  describe('the payer invoice', () => {
    const unsettled = (overrides: Record<string, unknown> = {}) =>
      payment({
        status: 'PENDING_INBOUND',
        sourcePaidAt: null,
        invoice: invoice({ status: 'PENDING', paidAt: null, ...overrides })
      })

    it('expires the invoice and the proxy payment when the wallet never saw it paid', async () => {
      load(unsettled({ expiresAt: past() }))
      listenerNwcRequest.mockResolvedValue({ state: 'pending' })

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 0 })
      expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'EXPIRED' } })
      )
      expect(paymentWrites()).toContainEqual(
        expect.objectContaining({
          status: 'EXPIRED',
          lastError: 'Payer invoice expired before settlement',
          leaseOwner: null
        })
      )
      expect(fetchDestinationMetadata).not.toHaveBeenCalled()
      expectNoNewPayment()
    })

    it('leaves the payment open when a settlement lands before it expires', async () => {
      load(unsettled({ expiresAt: past() }))
      listenerNwcRequest.mockResolvedValue({ state: 'pending' })
      vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 0 })

      await run()

      expect(paymentWrites()).not.toContainEqual(
        expect.objectContaining({ status: 'EXPIRED' })
      )
      expectNoNewPayment()
    })

    it.each([
      [
        'is for a different amount',
        { state: 'settled', amount: 99_999 },
        'Proxy source settlement amount does not match invoice'
      ],
      [
        'reports an amount that is not a whole number of msats',
        { state: 'settled', amount: 100_000.5 },
        'Proxy source settlement amount does not match invoice'
      ],
      [
        'carries the preimage of another invoice',
        { state: 'settled', amount: 100_000, preimage },
        'Proxy source preimage does not match payment hash'
      ]
    ])(
      'forwards nothing when the settlement the wallet reports %s',
      async (_case, lookup, message) => {
        load(unsettled())
        listenerNwcRequest.mockResolvedValue(lookup)

        const result = await run()

        expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
        expect(prismaMock.invoice.update).not.toHaveBeenCalled()
        expect(fetchDestinationMetadata).not.toHaveBeenCalled()
        expectNoNewPayment()
        expectBlocked(message)
      }
    )

    it('records the settlement time and preimage the wallet reports before forwarding', async () => {
      load(unsettled())
      listenerNwcRequest.mockResolvedValue({
        state: 'settled',
        amount: 100_000,
        preimage: sourcePreimage,
        settled_at: 1_700_000_000
      })
      listenerNwcPayment.mockResolvedValue(walletPaid())

      const result = await run()

      const paidAt = new Date(1_700_000_000_000)
      expect(result.completed).toBe(1)
      expect(prismaMock.invoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'PAID', preimage: sourcePreimage, paidAt }
        })
      )
      expect(prismaMock.proxyPayment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            status: 'FORWARDING',
            sourcePaidAt: paidAt,
            sourcePreimage
          }
        })
      )
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
    })

    it('forwards a payment proven after its invoice expired once the wallet confirms it', async () => {
      const paidAt = new Date('2026-01-02T03:04:05Z')
      load(
        payment({
          status: 'PENDING_INBOUND',
          sourcePaidAt: null,
          invoice: invoice({ paidAt, preimage: sourcePreimage })
        })
      )
      // Not every wallet returns the preimage: the one it was proven with stays.
      listenerNwcRequest.mockResolvedValue({ state: 'settled' })
      listenerNwcPayment.mockResolvedValue(walletPaid())

      const result = await run()

      expect(result.completed).toBe(1)
      expect(listenerNwcRequest).toHaveBeenCalledOnce()
      expect(prismaMock.proxyPayment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            status: 'FORWARDING',
            sourcePaidAt: paidAt,
            sourcePreimage
          }
        })
      )
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
    })
  })

  describe('a forwarded zap', () => {
    const zapRequest = { kind: 9734, pubkey: 'a'.repeat(64), tags: [] }
    const forwardedAt = new Date('2026-01-02T03:04:05Z')
    const zap = (overrides: Record<string, unknown> = {}) =>
      payment({
        zapRequest,
        zapRequestJson: JSON.stringify(zapRequest),
        sourcePreimage,
        forwardedAt,
        attempts: [settledAttempt()],
        ...overrides
      })
    const withSigner = () =>
      getProxySettlementConfig.mockResolvedValue({
        row: { walletId: '__lawallet_proxy__' },
        connectionString: 'nwc',
        receiptPrivateKey: 'c'.repeat(64)
      })

    it('publishes the receipt for the payer invoice and stores its event id', async () => {
      load(zap())
      withSigner()
      publishZapReceipt.mockResolvedValue({
        event: { id: 'receipt-1' },
        json: '{}'
      })

      const result = await run()

      expect(result.completed).toBe(1)
      expect(publishZapReceipt).toHaveBeenCalledWith({
        zapRequest,
        zapRequestJson: JSON.stringify(zapRequest),
        payerInvoice: 'lnbc1payer',
        payerPreimage: sourcePreimage,
        privateKeyHex: 'c'.repeat(64),
        // The persisted forwarding time keeps the receipt id stable on retries.
        createdAtSeconds: Math.floor(forwardedAt.getTime() / 1000)
      })
      expect(paymentWrites()).toEqual([
        expect.objectContaining({
          status: 'RECEIPT_PENDING',
          leaseOwner: WORKER,
          forwardedAt
        }),
        expect.objectContaining({
          status: 'COMPLETED',
          receiptEventId: 'receipt-1',
          leaseOwner: null
        })
      ])
      expectNoNewPayment()
    })

    it('dates the receipt of a first forward with the forwarding time it stored', async () => {
      load(
        zap({
          sourcePreimage: null,
          forwardedAt: null,
          invoice: invoice({ preimage: sourcePreimage }),
          attempts: []
        })
      )
      withSigner()
      listenerNwcPayment.mockResolvedValue(walletPaid())
      publishZapReceipt.mockResolvedValue({
        event: { id: 'receipt-1' },
        json: '{}'
      })

      const result = await run()

      expect(result.completed).toBe(1)
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
      // A retry re-signs from the stored time, so both must agree.
      const stored = paymentWrites()[0].forwardedAt as Date
      expect(publishZapReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          payerPreimage: sourcePreimage,
          createdAtSeconds: Math.floor(stored.getTime() / 1000)
        })
      )
    })

    it('keeps the forward recorded and pays nothing again when the relays do not take the receipt', async () => {
      load(zap())
      withSigner()
      publishZapReceipt.mockRejectedValue(
        new Error('Zap receipt relay publication timed out')
      )

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
      expect(paymentWrites()[0]).toMatchObject({
        status: 'RECEIPT_PENDING',
        forwardedAmountMsats: BigInt(99_500)
      })
      expectBlocked('Zap receipt relay publication timed out')
      expectNoNewPayment()
    })

    it('blocks a forwarded zap when no receipt signer is configured', async () => {
      load(zap())

      const result = await run()

      expect(result).toEqual({ claimed: 1, completed: 0, failed: 1 })
      expect(publishZapReceipt).not.toHaveBeenCalled()
      expectBlocked('Zap receipt signer is not configured')
      expectNoNewPayment()
    })
  })
})
