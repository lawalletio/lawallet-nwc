import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash, createHmac } from 'crypto'
import { NextRequest } from 'next/server'
import { assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const SECRET = 'listener-shared-secret-0123456789abcdef!'

const configState = vi.hoisted(() => ({
  secret: 'listener-shared-secret-0123456789abcdef!' as string | undefined
}))
const afterMock = vi.hoisted(() =>
  vi.fn((callback: () => void | Promise<void>) => {
    void callback()
  })
)

vi.mock('next/server', async importActual => ({
  ...(await importActual<typeof import('next/server')>()),
  after: afterMock
}))

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    // The route caps the raw body read (before HMAC verification) via
    // readRawBodyWithLimit, which resolves sizes from config.
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 102400 }
  }))
}))

vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({
    enabled: !!configState.secret,
    url: null,
    secret: configState.secret ?? null,
    requestTimeoutMs: 10000,
    urlSource: 'none',
    secretSource: configState.secret ? 'settings' : 'none',
    enabledSource: configState.secret ? 'settings' : 'none'
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))

vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

const fireAndForgetMock = vi.fn()
const reconcileProxyPaymentsMock = vi.hoisted(() => vi.fn())
const captureForwardingReceiptMock = vi.hoisted(() => vi.fn())
const reconcileRemoteWalletForwardingMock = vi.hoisted(() => vi.fn())
const enqueueRemoteWalletNotificationEventMock = vi.hoisted(() => vi.fn())
const reconcileRemoteWalletNotificationsMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {
    NWC_PAYMENT_RECEIVED: 'nwc.payment_received',
    NWC_PAYMENT_SENT: 'nwc.payment_sent',
    NWC_LISTENER_ERROR: 'nwc.listener_error',
    NWC_WALLET_DEAD: 'nwc.wallet_dead',
    INVOICE_PAID: 'invoice.paid',
    CARD_PAYMENT: 'card.payment'
  },
  invoiceLogMetadata: vi.fn(() => ({})),
  logActivity: {
    fireAndForget: (...args: unknown[]) => fireAndForgetMock(...args)
  }
}))
vi.mock('@/lib/proxy/reconcile', () => ({
  reconcileProxyPayments: reconcileProxyPaymentsMock
}))
vi.mock('@/lib/remote-wallet-forwarding/service', () => ({
  captureForwardingReceipt: captureForwardingReceiptMock,
  emitForwardingUpdated: vi.fn()
}))
vi.mock('@/lib/remote-wallet-forwarding/reconcile', () => ({
  reconcileRemoteWalletForwarding: reconcileRemoteWalletForwardingMock
}))
vi.mock('@/lib/remote-wallet-notifications/service', () => ({
  enqueueRemoteWalletNotificationEvent: enqueueRemoteWalletNotificationEventMock
}))
vi.mock('@/lib/remote-wallet-notifications/reconcile', () => ({
  reconcileRemoteWalletNotifications: reconcileRemoteWalletNotificationsMock
}))

import { POST } from '@/app/api/webhooks/nwc/route'
import { eventBus } from '@/lib/events/event-bus'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'

// A payment_received only settles with a preimage of the hash, so HASH is the
// real sha256 of the preimage `paymentReceived` carries.
const HASH = createHash('sha256')
  .update(Buffer.from('b'.repeat(64), 'hex'))
  .digest('hex')
const SENT_PREIMAGE = '11'.repeat(32)
const SENT_HASH = createHash('sha256')
  .update(Buffer.from(SENT_PREIMAGE, 'hex'))
  .digest('hex')
const PROXY_PREIMAGE = '22'.repeat(32)
const PROXY_HASH = createHash('sha256')
  .update(Buffer.from(PROXY_PREIMAGE, 'hex'))
  .digest('hex')

// Valid hex, but does not hash to SENT_HASH / PROXY_HASH.
const WRONG_PREIMAGE = '33'.repeat(32)

const paymentReceived = {
  type: 'payment_received',
  eventKey: 'event-key-1',
  walletId: 'wallet-1',
  receivedAt: Date.now(),
  payment: {
    paymentHash: HASH,
    preimage: 'b'.repeat(64),
    amountMsats: 21_000,
    feesPaidMsats: 0,
    settledAt: Math.floor(Date.now() / 1000),
    transaction: { amount: 21_000 }
  }
}

const pendingInvoice = {
  id: 'inv-1',
  paymentHash: HASH,
  bolt11: 'lnbc210n1test',
  amountSats: 21,
  description: 'test',
  purpose: 'LUD16_PAYMENT',
  status: 'PENDING',
  preimage: null,
  metadata: null,
  userId: 'user-1',
  expiresAt: new Date(Date.now() + 3600_000),
  paidAt: null,
  createdAt: new Date()
}

/**
 * Builds the request by signing the EXACT byte string sent as the body —
 * byte identity between the signed string and the wire body is load-bearing
 * for HMAC verification (do not use createNextRequest's body option, which
 * re-stringifies).
 */
function signedRequest(
  payload: unknown,
  overrides: {
    signature?: string
    timestamp?: string
    omitSignature?: boolean
  } = {}
): NextRequest {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const timestamp = overrides.timestamp ?? String(Date.now())
  const signature =
    overrides.signature ??
    'sha256=' +
      createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-lawallet-timestamp': timestamp
  }
  if (!overrides.omitSignature) headers['x-lawallet-signature'] = signature
  return new NextRequest('http://localhost:3000/api/webhooks/nwc', {
    method: 'POST',
    headers,
    body
  })
}

beforeEach(() => {
  resetPrismaMock()
  // No payments received: the archive balance guard sees an empty wallet.
  vi.mocked(prismaMock.invoice.aggregate).mockResolvedValue({
    _sum: { amountSats: null }
  } as never)
  vi.clearAllMocks()
  configState.secret = SECRET
  captureForwardingReceiptMock.mockResolvedValue(null)
  enqueueRemoteWalletNotificationEventMock.mockResolvedValue([])
  reconcileRemoteWalletForwardingMock.mockResolvedValue({
    claimed: 0,
    completed: 0,
    failed: 0
  })
  reconcileRemoteWalletNotificationsMock.mockResolvedValue({
    claimed: 0,
    succeeded: 0,
    failed: 0
  })
})

describe('POST /api/webhooks/nwc', () => {
  it('returns 404 when the listener secret is not configured', async () => {
    configState.secret = undefined
    const res = await POST(signedRequest(paymentReceived))
    expect(res.status).toBe(404)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
  })

  it('rejects a missing signature header with 401', async () => {
    const res = await POST(
      signedRequest(paymentReceived, { omitSignature: true })
    )
    expect(res.status).toBe(401)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
  })

  it('rejects a wrong signature with 401', async () => {
    const res = await POST(
      signedRequest(paymentReceived, { signature: 'sha256=' + 'f'.repeat(64) })
    )
    expect(res.status).toBe(401)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
  })

  it('rejects a signature computed over different bytes (tampered body)', async () => {
    const timestamp = String(Date.now())
    const otherBody = JSON.stringify({ ...paymentReceived, walletId: 'evil' })
    const signature =
      'sha256=' +
      createHmac('sha256', SECRET)
        .update(`${timestamp}.${otherBody}`)
        .digest('hex')
    const res = await POST(
      signedRequest(paymentReceived, { signature, timestamp })
    )
    expect(res.status).toBe(401)
  })

  it('rejects a stale timestamp with 401', async () => {
    const stale = String(Date.now() - 10 * 60 * 1000)
    const res = await POST(signedRequest(paymentReceived, { timestamp: stale }))
    expect(res.status).toBe(401)
  })

  it('rejects a schema-invalid payload with 400', async () => {
    const res = await POST(
      signedRequest({ type: 'payment_received', nope: true })
    )
    expect(res.status).toBe(400)
  })

  it('rejects an oversized body with 413 before any signature work', async () => {
    // 2 MB against the mocked 1 MB `large` cap. The limit must trip even with
    // a VALID signature — an unauthenticated (or wrongly-signed) large POST
    // must never be fully buffered before rejection.
    const res = await POST(
      signedRequest({
        ...paymentReceived,
        padding: 'x'.repeat(2 * 1024 * 1024)
      })
    )
    expect(res.status).toBe(413)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
  })

  it('accepts a fat payload under the 1 MB cap', async () => {
    // `payment.transaction` re-embeds the raw NWC transaction on top of the
    // flattened fields, so real events can comfortably exceed the 100 KB json
    // preset. A 413 here would be unrecoverable: the listener treats a
    // non-5xx/429 as non-retryable and its sweeper has no attempt cap, so the
    // payment would silently never land.
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      pendingInvoice as never
    )
    const res = await POST(
      signedRequest({
        ...paymentReceived,
        payment: {
          ...(paymentReceived as Record<string, any>).payment,
          transaction: { blob: 'x'.repeat(300 * 1024) }
        }
      })
    )
    expect(res.status).not.toBe(413)
  })

  it('marks a PENDING invoice PAID on payment_received and emits SSE', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      pendingInvoice as never
    )
    vi.mocked(prismaMock.invoice.update).mockResolvedValue({} as never)

    const res = await POST(signedRequest(paymentReceived))
    const body = (await assertResponse(res, 200)) as { received: boolean }

    expect(body).toEqual({ received: true })
    expect(prismaMock.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentHash: HASH },
        data: expect.objectContaining({
          status: 'PAID',
          preimage: 'b'.repeat(64)
        })
      })
    )
    const emitted = vi.mocked(eventBus.emit).mock.calls.map(([e]) => e.type)
    expect(emitted).toContain('invoices:updated')
    expect(emitted).toContain('listener:updated')

    // The INVOICE_PAID activity entry must reference the NWC connection
    // (RemoteWallet.id) that reported the payment.
    const invoicePaidCall = fireAndForgetMock.mock.calls.find(
      ([entry]) => (entry as { event: string }).event === 'invoice.paid'
    )
    expect(invoicePaidCall).toBeTruthy()
    expect(
      (invoicePaidCall![0] as { metadata: Record<string, unknown> }).metadata
    ).toEqual(
      expect.objectContaining({ remoteWalletId: 'wallet-1', recovered: false })
    )
  })

  // The reporting wallet can be the address owner's own NWC service: a
  // notification without a preimage of this hash proves no payment.
  it.each([
    ['a preimage that does not hash to the payment hash', 'f'.repeat(64)],
    ['no preimage at all', undefined]
  ])('does not settle a LUD-16 invoice on %s', async (_label, preimage) => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...pendingInvoice,
      remoteWalletId: 'wallet-1'
    } as never)

    const res = await POST(
      signedRequest({
        ...paymentReceived,
        payment: { ...paymentReceived.payment, preimage }
      })
    )

    await assertResponse(res, 200)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
  })

  it('does not settle an invoice from a different RemoteWallet', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...pendingInvoice,
      remoteWalletId: 'wallet-other'
    } as never)

    const res = await POST(signedRequest(paymentReceived))

    await assertResponse(res, 200)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
  })

  it('durably captures wallet forwarding before returning and wakes its reconciler', async () => {
    captureForwardingReceiptMock.mockResolvedValue('forward-receipt-1')
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(null)

    const res = await POST(signedRequest(paymentReceived))
    const body = (await assertResponse(res, 200)) as {
      received: boolean
      forwardingReceiptIds: string[]
    }

    expect(captureForwardingReceiptMock).toHaveBeenCalledWith(paymentReceived)
    expect(body.forwardingReceiptIds).toEqual(['forward-receipt-1'])
    expect(reconcileRemoteWalletForwardingMock).toHaveBeenCalledWith({
      ids: ['forward-receipt-1']
    })
  })

  it('flags recovered events in the activity metadata', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(null)

    const res = await POST(
      signedRequest({ ...paymentReceived, recovered: true })
    )
    await assertResponse(res, 200)

    const nwcCall = fireAndForgetMock.mock.calls.find(
      ([entry]) => (entry as { event: string }).event === 'nwc.payment_received'
    )
    expect(nwcCall).toBeTruthy()
    expect(
      (nwcCall![0] as { metadata: Record<string, unknown> }).metadata
    ).toEqual(
      expect.objectContaining({ remoteWalletId: 'wallet-1', recovered: true })
    )
  })

  it.each(['REGISTRATION', 'WALLET_ADDRESS'])(
    'leaves a %s invoice to its claim, which creates the address',
    async purpose => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...pendingInvoice,
        purpose
      } as any)

      const res = await POST(signedRequest(paymentReceived))

      expect(res.status).toBe(200)
      expect(prismaMock.invoice.update).not.toHaveBeenCalled()
      // Only that it was paid, so that retention keeps it.
      expect(prismaMock.invoice.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: pendingInvoice.id, paidAt: null },
        data: { paidAt: expect.any(Date) }
      })
    }
  )

  it('is idempotent: an already-PAID invoice is not updated, still 200', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...pendingInvoice,
      status: 'PAID',
      preimage: 'c'.repeat(64)
    } as never)

    const res = await POST(signedRequest(paymentReceived))
    await assertResponse(res, 200)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
  })

  it('atomically queues a proxy settlement without forwarding in the webhook', async () => {
    const proxyPayment = {
      id: 'proxy-payment-1',
      grossAmountMsats: BigInt(21_000),
      status: 'PENDING_INBOUND'
    }
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...pendingInvoice,
      paymentHash: PROXY_HASH,
      proxyPayment
    } as never)
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      walletId: '__lawallet_proxy__'
    } as never)
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({
      count: 1
    } as never)
    vi.mocked(prismaMock.proxyPayment.updateMany).mockImplementation((({
      where
    }: any) =>
      Promise.resolve({
        count: where.status.in.includes('PENDING_INBOUND') ? 1 : 0
      })) as never)

    const res = await POST(
      signedRequest({
        ...paymentReceived,
        walletId: '__lawallet_proxy__',
        payment: {
          ...paymentReceived.payment,
          paymentHash: PROXY_HASH,
          preimage: PROXY_PREIMAGE
        }
      })
    )
    const body = (await assertResponse(res, 200)) as {
      received: boolean
      settlementIds: string[]
    }

    expect(body).toEqual({
      received: true,
      settlementIds: ['proxy-payment-1']
    })
    expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inv-1', status: 'PENDING' },
        data: expect.objectContaining({ status: 'PAID' })
      })
    )
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'proxy-payment-1',
          status: { in: ['PENDING_INBOUND', 'BLOCKED'] }
        }),
        data: { status: 'READY_TO_FORWARD' }
      })
    )
    await vi.waitFor(() =>
      expect(reconcileProxyPaymentsMock).toHaveBeenCalledWith({
        ids: ['proxy-payment-1']
      })
    )
  })

  it('treats a duplicate paid proxy webhook as a safe reconciliation wake-up', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...pendingInvoice,
      paymentHash: PROXY_HASH,
      status: 'PAID',
      preimage: PROXY_PREIMAGE,
      proxyPayment: {
        id: 'proxy-payment-1',
        grossAmountMsats: BigInt(21_000),
        status: 'FORWARDING'
      }
    } as never)
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      walletId: '__lawallet_proxy__'
    } as never)

    const res = await POST(
      signedRequest({
        ...paymentReceived,
        walletId: '__lawallet_proxy__',
        payment: {
          ...paymentReceived.payment,
          paymentHash: PROXY_HASH,
          preimage: PROXY_PREIMAGE
        }
      })
    )
    await assertResponse(res, 200)

    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.proxyPayment.update).not.toHaveBeenCalled()
    await vi.waitFor(() =>
      expect(reconcileProxyPaymentsMock).toHaveBeenCalledWith({
        ids: ['proxy-payment-1']
      })
    )
  })

  it.each([
    ['whose invoice had expired', 'EXPIRED', 1],
    ['another delivery settled meanwhile', 'PENDING', 0]
  ])(
    'wakes the reconciler for a proxy payment %s',
    async (_case, status, recorded) => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...pendingInvoice,
        paymentHash: PROXY_HASH,
        status,
        proxyPayment: {
          id: 'proxy-payment-1',
          grossAmountMsats: BigInt(21_000),
          status: status === 'EXPIRED' ? 'EXPIRED' : 'PENDING_INBOUND'
        }
      } as never)
      vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
        walletId: '__lawallet_proxy__'
      } as never)
      const matching = (({ where }: any) =>
        Promise.resolve({
          count: JSON.stringify(where.status).includes('EXPIRED') ? recorded : 0
        })) as never
      vi.mocked(prismaMock.invoice.updateMany).mockImplementation(matching)
      vi.mocked(prismaMock.proxyPayment.updateMany).mockImplementation(matching)

      const res = await POST(
        signedRequest({
          ...paymentReceived,
          walletId: '__lawallet_proxy__',
          payment: {
            ...paymentReceived.payment,
            paymentHash: PROXY_HASH,
            preimage: PROXY_PREIMAGE
          }
        })
      )
      await assertResponse(res, 200)

      await vi.waitFor(() =>
        expect(reconcileProxyPaymentsMock).toHaveBeenCalledWith({
          ids: ['proxy-payment-1']
        })
      )
      // Only the delivery that settles the invoice announces it.
      expect(
        fireAndForgetMock.mock.calls.filter(
          ([entry]) => entry.event === 'invoice.paid'
        )
      ).toHaveLength(recorded)
    }
  )

  it('accepts a payment for an unknown payment hash without touching invoices', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(null)

    const res = await POST(signedRequest(paymentReceived))
    await assertResponse(res, 200)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
  })

  it('logs payment_sent without touching invoices', async () => {
    const res = await POST(
      signedRequest({ ...paymentReceived, type: 'payment_sent' })
    )
    await assertResponse(res, 200)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
    expect(fireAndForgetMock).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'nwc.payment_sent' })
    )
  })

  it.each(['DIRECT', 'LISTENER'] as const)(
    'reconciles an unresolved %s card attempt from a verified payment_sent notification',
    async transport => {
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
        id: 'attempt-1',
        requestId: 'request-1',
        cardId: 'card-1',
        counter: 7,
        walletId: 'wallet-1',
        paymentHash: SENT_HASH,
        bolt11: 'lnbc1cardinvoice',
        amountMsats: 21_000,
        transport,
        status: 'UNKNOWN',
        preimage: null,
        feesPaidMsats: null,
        errorCode: 'PAYMENT_OUTCOME_UNKNOWN',
        createdAt: new Date(),
        updatedAt: new Date(),
        resolvedAt: null
      } as never)
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockResolvedValue({
        count: 1
      } as never)

      const res = await POST(
        signedRequest({
          ...paymentReceived,
          type: 'payment_sent',
          payment: {
            ...paymentReceived.payment,
            paymentHash: SENT_HASH,
            preimage: SENT_PREIMAGE
          }
        })
      )
      await assertResponse(res, 200)

      expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'attempt-1',
            status: { in: ['PENDING', 'UNKNOWN'] },
            transport
          },
          data: expect.objectContaining({
            status: 'SUCCEEDED',
            transport,
            preimage: SENT_PREIMAGE,
            resolvedAt: expect.any(Date)
          })
        })
      )
      expect(eventBus.emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cards:updated' })
      )
    }
  )

  it('logs listener_error at WARN without touching invoices', async () => {
    const res = await POST(
      signedRequest({
        type: 'listener_error',
        eventKey: 'err-1',
        receivedAt: Date.now(),
        error: { code: 'connection_failed', message: 'relay unreachable' }
      })
    )
    await assertResponse(res, 200)
    expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
    expect(fireAndForgetMock).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'nwc.listener_error', level: 'WARN' })
    )
  })

  const walletDead = {
    type: 'wallet_dead',
    eventKey: 'dead-1',
    walletId: 'wallet-1',
    receivedAt: Date.now(),
    unresponsiveSeconds: 4 * 3600,
    relaysConnected: true
  }

  it('archives an ACTIVE LNCurl wallet as DEAD on wallet_dead', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE',
      config: { provider: 'lncurl' },
      name: 'LNCurl wallet'
    } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    const res = await POST(signedRequest(walletDead))
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'wallet-1', status: 'ACTIVE' },
        data: expect.objectContaining({ status: 'DEAD', isDefault: false })
      })
    )
    expect(fireAndForgetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'nwc.wallet_dead',
        level: 'WARN',
        userId: 'user-1'
      })
    )
  })

  it("never archives a non-LNCurl wallet — the user's own NWC is left alone", async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE',
      config: { provider: 'nwc' },
      name: 'My Alby'
    } as never)

    const res = await POST(signedRequest(walletDead))
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalled()
  })

  it('is idempotent: a wallet_dead replay for a non-ACTIVE wallet is a no-op', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'DEAD',
      config: { provider: 'lncurl' },
      name: 'LNCurl wallet'
    } as never)

    const res = await POST(signedRequest(walletDead))
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalled()
  })

  it('ignores a probe-confirmed report whose relays were down', async () => {
    const res = await POST(
      signedRequest({ ...walletDead, relaysConnected: false })
    )
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalled()
  })

  // Issue #279: a wallet whose NWC warm-up never succeeded emits no
  // notifications and can't be probed, so >48h of idleness is its only signal —
  // and it is archived regardless of provider.
  it('archives any wallet after 48h idle with a failed warm-up', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE',
      config: { provider: 'nwc' },
      name: 'My Alby'
    } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    const res = await POST(
      signedRequest({
        ...walletDead,
        unresponsiveSeconds: 50 * 3600,
        relaysConnected: false,
        reason: 'warmup_failed',
        lastState: 'error',
        everReady: false
      })
    )
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'DEAD',
          diedReason: 'warmup_failed'
        })
      })
    )
  })

  it('refuses an idle report that has not reached 48h', async () => {
    const res = await POST(
      signedRequest({
        ...walletDead,
        unresponsiveSeconds: 40 * 3600,
        relaysConnected: false,
        reason: 'idle'
      })
    )
    await assertResponse(res, 200)
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalled()
  })

  it('archives the LUD-16 proxy wallet when no RemoteWallet owns the id', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      null as never
    )
    vi.mocked(prismaMock.proxyServiceConfig.findFirst).mockResolvedValue({
      id: 'default',
      archivedAt: null,
      lastListenerSeenAt: null
    } as never)
    vi.mocked(prismaMock.proxyServiceConfig.updateMany).mockResolvedValue({
      count: 1
    } as never)

    const res = await POST(
      signedRequest({
        ...walletDead,
        walletId: '0f6f6f2a-8f7d-4f2e-9d3a-3e6f1a2b4c5d',
        unresponsiveSeconds: 60 * 3600,
        relaysConnected: false,
        reason: 'idle',
        everReady: true
      })
    )
    await assertResponse(res, 200)
    expect(prismaMock.proxyServiceConfig.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          enabled: false,
          archivedReason: 'idle'
        })
      })
    )
  })

  // The listener parks the wallet and mutes its warmup errors on the strength
  // of the ack. A 2xx alone means "report accepted"; only `walletDeadOutcome`
  // says whether web actually archived anything.
  it('reports `archived` in the ack when it archived the wallet', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE',
      config: { provider: 'lncurl' },
      name: 'LNCurl wallet'
    } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    const res = await POST(signedRequest(walletDead))
    expect(await assertResponse(res, 200)).toMatchObject({
      received: true,
      walletDeadOutcome: 'archived'
    })
  })

  it('reports `ignored` — a refused report must not read as an archive', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'ACTIVE',
      config: { provider: 'nwc' },
      name: 'My Alby'
    } as never)

    const res = await POST(signedRequest(walletDead))
    expect(await assertResponse(res, 200)).toMatchObject({
      walletDeadOutcome: 'ignored'
    })
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalled()
  })

  it('reports `noop` for an already-archived wallet', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'DEAD',
      config: { provider: 'lncurl' },
      name: 'LNCurl wallet'
    } as never)

    const res = await POST(signedRequest(walletDead))
    expect(await assertResponse(res, 200)).toMatchObject({
      walletDeadOutcome: 'noop'
    })
  })

  it('reports `unknown_wallet` rather than a silent success', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      null as never
    )
    vi.mocked(prismaMock.proxyServiceConfig.findFirst).mockResolvedValue(
      null as never
    )

    const res = await POST(
      signedRequest({
        ...walletDead,
        unresponsiveSeconds: 60 * 3600,
        reason: 'idle'
      })
    )
    expect(await assertResponse(res, 200)).toMatchObject({
      walletDeadOutcome: 'unknown_wallet'
    })
  })

  it('omits the outcome entirely for a payment webhook', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(null as never)

    const res = await POST(
      signedRequest({
        type: 'payment_received',
        eventKey: 'evt-outcome',
        walletId: 'wallet-1',
        receivedAt: Date.now(),
        payment: {
          paymentHash: 'a'.repeat(64),
          amountMsats: 1000,
          transaction: {}
        }
      })
    )
    const body = (await assertResponse(res, 200)) as Record<string, unknown>
    expect(body.received).toBe(true)
    expect(body).not.toHaveProperty('walletDeadOutcome')
  })

  it('refuses to archive the LUD-16 proxy on the short probe signal', async () => {
    // The proxy credential is the operator's own Alby/self-hosted node — the
    // same class the probe path already refuses for a user's wallet. Archiving
    // it disables LUD-16 intake for the whole deployment.
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      null as never
    )

    const res = await POST(
      signedRequest({
        ...walletDead,
        walletId: '0f6f6f2a-8f7d-4f2e-9d3a-3e6f1a2b4c5d',
        reason: 'unresponsive'
      })
    )
    expect(await assertResponse(res, 200)).toMatchObject({
      walletDeadOutcome: 'ignored'
    })
    expect(prismaMock.proxyServiceConfig.updateMany).not.toHaveBeenCalled()
  })

  it('does not stamp lastListenerSeenAt from a wallet_dead report', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-1',
      userId: 'user-1',
      status: 'DEAD',
      config: { provider: 'lncurl' },
      name: 'LNCurl wallet'
    } as never)

    const res = await POST(signedRequest(walletDead))
    await assertResponse(res, 200)
    // The listener answering proves nothing about the WALLET, and stamping it
    // would make the archive rule's own contradiction check always fire.
    expect(prismaMock.proxyServiceConfig.updateMany).not.toHaveBeenCalled()
  })

  it('settles a card attempt that was already REJECTED when proof arrives, and raises it', async () => {
    // Proof outranks the rejection on record, and an operator has to see it.
    vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
      id: 'attempt-1',
      requestId: 'request-1',
      cardId: 'card-1',
      counter: 7,
      walletId: 'wallet-1',
      paymentHash: SENT_HASH,
      bolt11: 'lnbc1cardinvoice',
      amountMsats: 21_000,
      transport: 'LISTENER',
      status: 'REJECTED',
      preimage: null,
      feesPaidMsats: null,
      errorCode: 'PAYMENT_FAILED',
      createdAt: new Date(),
      updatedAt: new Date(),
      resolvedAt: new Date()
    } as never)
    // Not unresolved any more, so the first compare-and-set matches nothing.
    vi.mocked(prismaMock.cardPaymentAttempt.updateMany)
      .mockResolvedValueOnce({ count: 0 } as never)
      .mockResolvedValueOnce({ count: 1 } as never)

    const res = await POST(
      signedRequest({
        ...paymentReceived,
        type: 'payment_sent',
        payment: {
          ...paymentReceived.payment,
          paymentHash: SENT_HASH,
          preimage: SENT_PREIMAGE
        }
      })
    )
    await assertResponse(res, 200)

    expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'attempt-1', transport: 'LISTENER', status: 'REJECTED' },
      data: expect.objectContaining({
        status: 'SUCCEEDED',
        preimage: SENT_PREIMAGE,
        resolvedAt: expect.any(Date)
      })
    })
    // The rejection the wallet gave stays on the row as evidence.
    expect(
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mock.lastCall?.[0]
        .data
    ).not.toHaveProperty('errorCode')
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Card payment settled after it was reported rejected'
      }),
      'card-pay'
    )
    expect(fireAndForgetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'ERROR',
        event: 'card.payment',
        metadata: expect.objectContaining({
          requestId: 'request-1',
          rejectedAs: 'PAYMENT_FAILED'
        })
      })
    )
  })

  it('leaves an already SUCCEEDED card attempt alone', async () => {
    vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
      id: 'attempt-1',
      requestId: 'request-1',
      walletId: 'wallet-1',
      paymentHash: SENT_HASH,
      transport: 'LISTENER',
      status: 'SUCCEEDED'
    } as never)

    const res = await POST(
      signedRequest({
        ...paymentReceived,
        type: 'payment_sent',
        payment: {
          ...paymentReceived.payment,
          paymentHash: SENT_HASH,
          preimage: SENT_PREIMAGE
        }
      })
    )
    await assertResponse(res, 200)
    expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
  })

  describe('preimage / amount mismatches are reported to Sentry', () => {
    const sentWithWrongPreimage = {
      ...paymentReceived,
      type: 'payment_sent',
      payment: {
        ...paymentReceived.payment,
        paymentHash: SENT_HASH,
        preimage: WRONG_PREIMAGE
      }
    }

    it('remote-wallet forward attempt: does not resolve the attempt', async () => {
      vi.mocked(
        prismaMock.remoteWalletForwardAttempt.findFirst
      ).mockResolvedValue({
        id: 'forward-attempt-1',
        paymentHash: SENT_HASH,
        legId: 'forward-leg-1'
      } as never)

      const res = await POST(signedRequest(sentWithWrongPreimage))
      const body = (await assertResponse(res, 200)) as Record<string, unknown>

      expect(body).not.toHaveProperty('forwardingReceiptIds')
      expect(
        prismaMock.remoteWalletForwardAttempt.updateMany
      ).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        'nwc.remote_wallet_forward_preimage_mismatch',
        'nwc-webhook'
      )
    })

    it('proxy forward attempt: locks the payment before it settles the attempt', async () => {
      vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue({
        id: 'proxy-attempt-1',
        paymentHash: SENT_HASH,
        proxyPaymentId: 'proxy-payment-1'
      } as never)
      vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
        walletId: 'wallet-1'
      } as never)
      vi.mocked(prismaMock.proxyForwardAttempt.updateMany).mockResolvedValue({
        count: 1
      })

      const res = await POST(
        signedRequest({
          ...sentWithWrongPreimage,
          payment: { ...sentWithWrongPreimage.payment, preimage: SENT_PREIMAGE }
        })
      )
      const body = (await assertResponse(res, 200)) as Record<string, unknown>

      expect(body.settlementIds).toEqual(['proxy-payment-1'])
      // The owner's destination change locks payment then attempt; the same
      // order here is what keeps the two from deadlocking.
      const [sql, id] = vi.mocked(prismaMock.$queryRaw).mock
        .calls[0] as unknown as [TemplateStringsArray, string]
      expect(sql.join('?')).toMatch(/FROM "ProxyPayment"[\s\S]*FOR UPDATE/)
      expect(id).toBe('proxy-payment-1')
      const order = (fn: unknown) =>
        vi.mocked(fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
      expect(order(prismaMock.$queryRaw)).toBeLessThan(
        order(prismaMock.proxyForwardAttempt.updateMany)
      )
      expect(order(prismaMock.proxyForwardAttempt.updateMany)).toBeLessThan(
        order(prismaMock.proxyPayment.updateMany)
      )
    })

    it('proxy forward attempt: does not mark it SUCCEEDED', async () => {
      vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue({
        id: 'proxy-attempt-1',
        paymentHash: SENT_HASH,
        proxyPaymentId: 'proxy-payment-1'
      } as never)
      vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
        walletId: 'wallet-1'
      } as never)

      const res = await POST(signedRequest(sentWithWrongPreimage))
      const body = (await assertResponse(res, 200)) as Record<string, unknown>

      expect(body).not.toHaveProperty('settlementIds')
      expect(prismaMock.proxyForwardAttempt.updateMany).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        'nwc.proxy_payment_sent_preimage_mismatch',
        'nwc-webhook'
      )
    })

    it('card payment attempt: leaves the row unresolved', async () => {
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
        id: 'attempt-1',
        requestId: 'request-1',
        walletId: 'wallet-1',
        paymentHash: SENT_HASH,
        transport: 'DIRECT',
        status: 'UNKNOWN'
      } as never)

      const res = await POST(signedRequest(sentWithWrongPreimage))
      await assertResponse(res, 200)

      expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        'nwc.payment_sent_preimage_mismatch',
        'nwc-webhook'
      )
      expect(eventBus.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cards:updated' })
      )
    })

    // 200 would tell the listener the event is delivered, and with it the only
    // proof that the payment settled.
    it('card payment attempt: a failed write answers 5xx so the event is sent again', async () => {
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
        id: 'attempt-1',
        requestId: 'request-1',
        walletId: 'wallet-1',
        paymentHash: SENT_HASH,
        transport: 'LISTENER',
        status: 'UNKNOWN'
      } as never)
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockRejectedValue(
        new Error('Timed out fetching a new connection from the pool')
      )

      const res = await POST(
        signedRequest({
          ...sentWithWrongPreimage,
          payment: { ...sentWithWrongPreimage.payment, preimage: SENT_PREIMAGE }
        })
      )

      expect(res.status).toBe(500)
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.anything(),
        'nwc.payment_sent_preimage_mismatch'
      )
    })

    it('card payment attempt without a preimage: stays unresolved, never guessed paid', async () => {
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
        id: 'attempt-1',
        requestId: 'request-1',
        walletId: 'wallet-1',
        paymentHash: SENT_HASH,
        transport: 'DIRECT',
        status: 'PENDING'
      } as never)

      const { preimage: _omitted, ...payment } = sentWithWrongPreimage.payment
      const res = await POST(
        signedRequest({ ...sentWithWrongPreimage, payment })
      )
      await assertResponse(res, 200)

      expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        { requestId: 'request-1', paymentHash: SENT_HASH },
        'nwc.payment_sent_missing_preimage'
      )
      expect(eventBus.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cards:updated' })
      )
    })

    const proxyInvoice = {
      ...pendingInvoice,
      paymentHash: PROXY_HASH,
      proxyPayment: {
        id: 'proxy-payment-1',
        grossAmountMsats: BigInt(21_000),
        status: 'PENDING_INBOUND'
      }
    }
    const proxyReceived = (payment: Record<string, unknown>) => ({
      ...paymentReceived,
      walletId: '__lawallet_proxy__',
      payment: {
        ...paymentReceived.payment,
        paymentHash: PROXY_HASH,
        ...payment
      }
    })

    beforeEach(() => {
      vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
        walletId: '__lawallet_proxy__'
      } as never)
    })

    it('proxy payment_received with the wrong amount: does not settle', async () => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
        proxyInvoice as never
      )

      const res = await POST(
        signedRequest(
          proxyReceived({ preimage: PROXY_PREIMAGE, amountMsats: 20_000 })
        )
      )
      const body = (await assertResponse(res, 200)) as Record<string, unknown>

      expect(body).not.toHaveProperty('settlementIds')
      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        'nwc.proxy_payment_received_amount_mismatch',
        'nwc-webhook'
      )
    })

    it('proxy payment_received with a wrong preimage: does not settle', async () => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
        proxyInvoice as never
      )

      const res = await POST(
        signedRequest(proxyReceived({ preimage: WRONG_PREIMAGE }))
      )
      const body = (await assertResponse(res, 200)) as Record<string, unknown>

      expect(body).not.toHaveProperty('settlementIds')
      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        'nwc.proxy_payment_received_preimage_mismatch',
        'nwc-webhook'
      )
    })
  })
})

describe('POST /api/webhooks/nwc — withdraw links', () => {
  const sent = (preimage: string) => ({
    ...paymentReceived,
    type: 'payment_sent',
    payment: {
      ...paymentReceived.payment,
      paymentHash: SENT_HASH,
      preimage
    }
  })
  /** The ledger row of the claim: link-1, attempt 2, dispatched by wallet-1. */
  const ledgerRow = {
    attempt: 2,
    link: {
      id: 'link-1',
      userId: 'user-1',
      walletId: 'wallet-1',
      paymentHash: SENT_HASH
    }
  }

  it('settles the claim in flight for that exact attempt', async () => {
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
      ledgerRow as never
    )
    vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
      count: 1
    })

    await assertResponse(await POST(signedRequest(sent(SENT_PREIMAGE))), 200)

    expect(prismaMock.withdrawLinkAttempt.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { paymentHash: SENT_HASH } })
    )
    expect(prismaMock.withdrawLink.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'link-1',
        status: 'PENDING',
        attempt: 2,
        paymentHash: SENT_HASH
      },
      data: expect.objectContaining({
        status: 'PAID',
        preimage: SENT_PREIMAGE
      })
    })
  })

  it('ignores a hash another wallet dispatched', async () => {
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue({
      ...ledgerRow,
      link: { ...ledgerRow.link, walletId: 'wallet-2' }
    } as never)

    await assertResponse(await POST(signedRequest(sent(SENT_PREIMAGE))), 200)
    expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
  })

  it('settles a claim that was released before its proof arrived', async () => {
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
      ledgerRow as never
    )
    // Released: the link is ACTIVE again and no longer carries the hash.
    vi.mocked(prismaMock.withdrawLink.findUnique).mockResolvedValue({
      status: 'ACTIVE',
      paymentHash: null
    } as never)
    vi.mocked(prismaMock.withdrawLink.updateMany)
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
    vi.mocked(prismaMock.withdrawLinkAttempt.updateMany).mockResolvedValue({
      count: 1
    })

    await assertResponse(await POST(signedRequest(sent(SENT_PREIMAGE))), 200)

    expect(prismaMock.withdrawLinkAttempt.updateMany).toHaveBeenCalledWith({
      where: { paymentHash: SENT_HASH, linkId: 'link-1', preimage: null },
      data: { preimage: SENT_PREIMAGE, paidAt: expect.any(Date) }
    })
    expect(prismaMock.withdrawLink.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'link-1',
        status: { in: ['ACTIVE', 'REVOKED'] },
        paymentHash: null
      },
      data: expect.objectContaining({
        status: 'PAID',
        paymentHash: SENT_HASH,
        preimage: SENT_PREIMAGE
      })
    })
  })

  it('never settles on a preimage that does not prove the hash', async () => {
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
      ledgerRow as never
    )
    await assertResponse(await POST(signedRequest(sent(WRONG_PREIMAGE))), 200)
    expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
  })
})

describe('POST /api/webhooks/nwc — payment_sent across domains', () => {
  const sent = {
    ...paymentReceived,
    type: 'payment_sent',
    payment: {
      ...paymentReceived.payment,
      paymentHash: SENT_HASH,
      preimage: SENT_PREIMAGE
    }
  }
  const proxyAttempt = {
    id: 'proxy-attempt-1',
    paymentHash: SENT_HASH,
    proxyPaymentId: 'proxy-payment-1'
  }
  /** The ledger row of the claim: link-1, attempt 2, dispatched by wallet-1. */
  const ledgerRow = {
    attempt: 2,
    link: {
      id: 'link-1',
      userId: 'user-1',
      walletId: 'wallet-1',
      paymentHash: SENT_HASH
    }
  }
  const cardAttempt = {
    id: 'attempt-1',
    requestId: 'request-1',
    cardId: 'card-1',
    walletId: 'wallet-1',
    paymentHash: SENT_HASH,
    bolt11: 'lnbc1cardinvoice',
    amountMsats: 21_000,
    transport: 'DIRECT',
    status: 'UNKNOWN'
  }

  it('looks the four domains up at once, not one after the other', async () => {
    // Every lookup hangs until released: a sequential handler would start the
    // first and never reach the others.
    const pending: Array<(value: null) => void> = []
    const hang = () => new Promise<null>(resolve => pending.push(resolve))
    const lookups = [
      prismaMock.remoteWalletForwardAttempt.findFirst,
      prismaMock.proxyForwardAttempt.findFirst,
      prismaMock.withdrawLinkAttempt.findUnique,
      prismaMock.cardPaymentAttempt.findUnique
    ]
    for (const lookup of lookups) {
      vi.mocked(lookup as ReturnType<typeof vi.fn>).mockImplementation(hang)
    }

    const response = POST(signedRequest(sent))
    await vi.waitFor(() => expect(pending).toHaveLength(4))
    for (const lookup of lookups) expect(lookup).toHaveBeenCalledOnce()

    pending.forEach(release => release(null))
    await assertResponse(await response, 200)
  })

  it('may settle an attempt the web side had already rejected or expired', async () => {
    await assertResponse(await POST(signedRequest(sent)), 200)

    // The reconcilers rely on the wallet's proof landing on such an attempt.
    // The newest attempt, whatever its status: filtering out a settled one
    // would hand a second delivery to an older, rejected attempt.
    expect(prismaMock.proxyForwardAttempt.findFirst).toHaveBeenCalledWith({
      where: { paymentHash: SENT_HASH },
      orderBy: { createdAt: 'desc' }
    })
    expect(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).toHaveBeenCalledWith({
      where: {
        paymentHash: SENT_HASH,
        leg: { receipt: { walletId: 'wallet-1' } }
      },
      orderBy: { createdAt: 'desc' }
    })
  })

  it('settles a remote-wallet forward attempt and wakes its reconciler', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).mockResolvedValue({
      id: 'forward-attempt-1',
      paymentHash: SENT_HASH,
      legId: 'forward-leg-1'
    } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardLeg.findUniqueOrThrow
    ).mockResolvedValue({ receiptId: 'forward-receipt-1' } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).mockResolvedValue({ count: 1 })

    const body = (await assertResponse(
      await POST(signedRequest(sent)),
      200
    )) as Record<string, unknown>

    expect(body.forwardingReceiptIds).toEqual(['forward-receipt-1'])
    expect(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).toHaveBeenCalledWith({
      where: {
        id: 'forward-attempt-1',
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: expect.objectContaining({
        status: 'SUCCEEDED',
        preimage: SENT_PREIMAGE,
        resolvedAt: expect.any(Date)
      })
    })
    expect(prismaMock.remoteWalletForwardReceipt.update).toHaveBeenCalledWith({
      where: { id: 'forward-receipt-1' },
      data: { nextRetryAt: expect.any(Date) }
    })
    expect(reconcileRemoteWalletForwardingMock).toHaveBeenCalledWith({
      ids: ['forward-receipt-1']
    })
  })

  it('leaves the receipt alone when another delivery already settled the attempt', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).mockResolvedValue({
      id: 'forward-attempt-1',
      paymentHash: SENT_HASH,
      legId: 'forward-leg-1'
    } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardLeg.findUniqueOrThrow
    ).mockResolvedValue({ receiptId: 'forward-receipt-1' } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).mockResolvedValue({ count: 0 })

    const body = (await assertResponse(
      await POST(signedRequest(sent)),
      200
    )) as Record<string, unknown>

    expect(body).not.toHaveProperty('forwardingReceiptIds')
    expect(prismaMock.remoteWalletForwardReceipt.update).not.toHaveBeenCalled()
  })

  it('settles only the proxy forward when it matches, though a claim and a card payment were found too', async () => {
    vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue(
      proxyAttempt as never
    )
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      walletId: 'wallet-1'
    } as never)
    vi.mocked(prismaMock.proxyForwardAttempt.updateMany).mockResolvedValue({
      count: 1
    })
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
      ledgerRow as never
    )
    vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue(
      cardAttempt as never
    )

    const body = (await assertResponse(
      await POST(signedRequest(sent)),
      200
    )) as Record<string, unknown>

    expect(body.settlementIds).toEqual(['proxy-payment-1'])
    // The write is guarded on the same statuses the lookup accepts, so proof
    // still lands on an attempt the web side had rejected or expired.
    expect(prismaMock.proxyForwardAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'proxy-attempt-1',
          status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
        },
        data: expect.objectContaining({ status: 'SUCCEEDED' })
      })
    )
    expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
  })

  it('settles the proxy forward even when a later lookup fails', async () => {
    vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue(
      proxyAttempt as never
    )
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      walletId: 'wallet-1'
    } as never)
    vi.mocked(prismaMock.proxyForwardAttempt.updateMany).mockResolvedValue({
      count: 1
    })
    // The claim and the card payment come after the proxy forward: their
    // lookups failing must not undo, or even delay, a settlement before them.
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockRejectedValue(
      new Error('database is away')
    )
    vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockRejectedValue(
      new Error('database is away')
    )

    const body = (await assertResponse(
      await POST(signedRequest(sent)),
      200
    )) as Record<string, unknown>

    expect(body.settlementIds).toEqual(['proxy-payment-1'])
  })

  it('fails the delivery when the lookup it needs next fails, after settling what came before', async () => {
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.findFirst
    ).mockResolvedValue({
      id: 'forward-attempt-1',
      paymentHash: SENT_HASH,
      legId: 'forward-leg-1'
    } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardLeg.findUniqueOrThrow
    ).mockResolvedValue({ receiptId: 'forward-receipt-1' } as never)
    vi.mocked(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).mockResolvedValue({ count: 1 })
    vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockRejectedValue(
      new Error('database is away')
    )

    // The listener retries on a 500; the forward it already settled no-ops.
    await assertResponse(await POST(signedRequest(sent)), 500)
    expect(
      prismaMock.remoteWalletForwardAttempt.updateMany
    ).toHaveBeenCalledOnce()
  })

  describe('a delivery that arrives twice', () => {
    it('proxy forward: handled, nothing to reconcile, and no other domain settles', async () => {
      vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue(
        proxyAttempt as never
      )
      vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
        walletId: 'wallet-1'
      } as never)
      vi.mocked(prismaMock.proxyForwardAttempt.updateMany).mockResolvedValue({
        count: 0
      })
      vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
        ledgerRow as never
      )

      const body = (await assertResponse(
        await POST(signedRequest(sent)),
        200
      )) as Record<string, unknown>

      expect(body).not.toHaveProperty('settlementIds')
      expect(prismaMock.proxyPayment.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
    })

    it('withdraw-link claim: the second proof changes nothing and tells nobody', async () => {
      vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
        ledgerRow as never
      )
      // Already PAID by the first delivery, for this same hash.
      vi.mocked(prismaMock.withdrawLink.findUnique).mockResolvedValue({
        status: 'PAID',
        paymentHash: SENT_HASH
      } as never)
      vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
        count: 0
      })

      await assertResponse(await POST(signedRequest(sent)), 200)

      expect(prismaMock.withdrawLink.updateMany).toHaveBeenCalledOnce()
      expect(eventBus.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'withdraw-links:updated' })
      )
    })

    it('card payment: the second proof changes nothing and tells nobody', async () => {
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue(
        cardAttempt as never
      )
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockResolvedValue({
        count: 0
      })

      await assertResponse(await POST(signedRequest(sent)), 200)

      // Neither the unresolved nor the rejected guard matched a row.
      expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenCalledTimes(2)
      expect(eventBus.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cards:updated' })
      )
    })
  })

  it('falls through to the claim when the proxy attempt belongs to another wallet', async () => {
    vi.mocked(prismaMock.proxyForwardAttempt.findFirst).mockResolvedValue(
      proxyAttempt as never
    )
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      walletId: 'some-other-wallet'
    } as never)
    vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue(
      ledgerRow as never
    )
    vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
      count: 1
    })
    vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue(
      cardAttempt as never
    )

    const body = (await assertResponse(
      await POST(signedRequest(sent)),
      200
    )) as Record<string, unknown>

    expect(body).not.toHaveProperty('settlementIds')
    expect(prismaMock.proxyForwardAttempt.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.withdrawLink.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PAID' })
      })
    )
    // The claim took the event: the card payment is left for its own proof.
    expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
  })

  it.each([
    ['UNKNOWN', null, false, 'the card and the link'],
    ['UNKNOWN', null, true, 'the card'],
    ['SUCCEEDED', null, false, 'the link'],
    ['SUCCEEDED', null, true, 'nobody'],
    ['REJECTED', 'LOOKUP_REJECTED', false, 'the card and the link'],
    ['REJECTED', 'LOOKUP_REJECTED', true, 'the card'],
    ['REJECTED', 'PAYMENT_FAILED', true, 'the card'],
    ['REJECTED', null, true, 'the card'],
    ['REJECTED', 'NOT_STARTED', false, 'the link'],
    ['REJECTED', 'NOT_STARTED', true, 'the link'],
    ['REJECTED', 'INSUFFICIENT_BALANCE', true, 'the link']
  ])(
    'one invoice, a card attempt (%s, %s) and a released claim (not sent: %s): the proof is written to %s',
    async (status, errorCode, notSent, owner) => {
      vi.mocked(prismaMock.withdrawLinkAttempt.findUnique).mockResolvedValue({
        ...ledgerRow,
        notSent,
        link: { ...ledgerRow.link, paymentHash: null }
      } as never)
      vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockResolvedValue({
        ...cardAttempt,
        status,
        errorCode
      } as never)
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockResolvedValue({
        count: 1
      })
      vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
        count: 1
      })

      await assertResponse(await POST(signedRequest(sent)), 200)

      const written = [
        prismaMock.cardPaymentAttempt.updateMany,
        prismaMock.withdrawLink.updateMany
      ].map(write => vi.mocked(write).mock.calls.length > 0)
      expect(written).toEqual([
        owner.includes('the card'),
        owner.includes('the link')
      ])
    }
  )

  it('answers the listener before it stamps lastListenerSeenAt, and survives the stamp failing', async () => {
    let stamp: (() => Promise<void>) | undefined
    afterMock.mockImplementationOnce(callback => {
      stamp = callback as () => Promise<void>
    })
    vi.mocked(prismaMock.proxyServiceConfig.updateMany).mockRejectedValue(
      new Error('database is away')
    )

    await assertResponse(await POST(signedRequest(sent)), 200)

    // Deferred: nothing was written while the listener waited.
    expect(prismaMock.proxyServiceConfig.updateMany).not.toHaveBeenCalled()
    await expect(stamp!()).resolves.toBeUndefined()
    expect(prismaMock.proxyServiceConfig.updateMany).toHaveBeenCalledWith({
      where: { walletId: 'wallet-1' },
      data: { lastListenerSeenAt: expect.any(Date) }
    })
  })
})
