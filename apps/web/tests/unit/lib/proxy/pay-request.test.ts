import { createHash, randomBytes } from 'node:crypto'
import b11 from 'bolt11'
import { finalizeEvent } from 'nostr-tools/pure'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { signedInvoice } from '@/tests/helpers/bolt11'

const {
  getActiveProxyConfig,
  getListenerConfig,
  makeInvoice,
  fetchDestinationMetadata
} = vi.hoisted(() => ({
  getActiveProxyConfig: vi.fn(),
  getListenerConfig: vi.fn(),
  makeInvoice: vi.fn(),
  fetchDestinationMetadata: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/proxy/config', () => ({
  getActiveProxyConfig,
  holdProxyConfig: async () => true
}))
vi.mock('@/lib/listener-config', () => ({ getListenerConfig }))
vi.mock('@/lib/proxy/lnurl', () => ({ fetchDestinationMetadata }))
vi.mock('@/lib/wallet/drivers', () => ({
  driverForWallet: vi.fn(() => ({
    driver: { makeInvoice },
    config: { connectionString: 'nwc', mode: 'SEND_RECEIVE' }
  }))
}))

import { createProxyPayRequest } from '@/lib/proxy/pay-request'

const proxyConfig = (overrides: Record<string, unknown> = {}) => ({
  row: { id: 'default', feeBps: 50 },
  connectionString: 'nostr+walletconnect://proxy',
  receiptPrivateKey: 'c'.repeat(64),
  ...overrides
})

function input(overrides: Record<string, unknown> = {}) {
  return {
    username: 'alice',
    userId: 'user-1',
    destination: 'bob@destination.example',
    blockedHosts: ['lawallet.example'],
    amountMsats: 100_000,
    ...overrides
  }
}

/** The proxy wallet answers `make_invoice` with this invoice. */
function walletReturns(invoice: { bolt11: string; paymentHash?: string }) {
  makeInvoice.mockResolvedValue(invoice)
  return invoice
}

/** A signed invoice that commits to `descriptionHash`, as NIP-57 requires. */
function invoiceCommittingTo(descriptionHash: string, msats: number) {
  const paymentHash = createHash('sha256').update(randomBytes(32)).digest('hex')
  const encoded = b11.encode({
    millisatoshis: String(msats),
    timestamp: Math.floor(Date.now() / 1000),
    tags: [
      { tagName: 'payment_hash', data: paymentHash },
      { tagName: 'payment_secret', data: randomBytes(32).toString('hex') },
      { tagName: 'purpose_commit_hash', data: descriptionHash },
      { tagName: 'expire_time', data: 3600 }
    ]
  } as Parameters<typeof b11.encode>[0])
  const { paymentRequest } = b11.sign(encoded, randomBytes(32))
  return { bolt11: paymentRequest as string, paymentHash }
}

function signedZapRequest(amountMsats: number) {
  return JSON.stringify(
    finalizeEvent(
      {
        kind: 9734,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [
          ['p', 'ab'.repeat(32)],
          ['amount', String(amountMsats)],
          ['relays', 'wss://relay.example']
        ]
      },
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    )
  )
}

function expectNothingStored() {
  expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  expect(prismaMock.proxyPayment.create).not.toHaveBeenCalled()
}

function expectIntentDropped() {
  expect(prismaMock.proxyInvoiceIntent.delete).toHaveBeenCalledWith({
    where: { id: 'intent-1' }
  })
}

function expectNothingMinted() {
  expect(prismaMock.proxyInvoiceIntent.create).not.toHaveBeenCalled()
  expect(makeInvoice).not.toHaveBeenCalled()
  expectNothingStored()
}

describe('createProxyPayRequest edges', () => {
  beforeEach(() => {
    resetPrismaMock()
    vi.clearAllMocks()
    getActiveProxyConfig.mockResolvedValue(proxyConfig())
    getListenerConfig.mockResolvedValue({ enabled: true })
    fetchDestinationMetadata.mockResolvedValue({
      tag: 'payRequest',
      callback: 'https://destination.example/cb',
      minSendable: 1_000,
      maxSendable: 1_000_000,
      metadata: '[]',
      commentAllowed: 10
    })
    vi.mocked(prismaMock.proxyInvoiceIntent.create).mockResolvedValue({
      id: 'intent-1'
    } as never)
    vi.mocked(prismaMock.proxyInvoiceIntent.delete).mockResolvedValue(
      {} as never
    )
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1'
    } as never)
    vi.mocked(prismaMock.proxyPayment.create).mockResolvedValue({
      id: 'proxy-payment-1'
    } as never)
  })

  it.each([
    ['the proxy is disabled or has no wallet', null, { enabled: true }],
    ['the listener is disabled', proxyConfig(), { enabled: false }]
  ])(
    'answers 503 without contacting the destination when %s',
    async (_case, config, listener) => {
      getActiveProxyConfig.mockResolvedValue(config)
      getListenerConfig.mockResolvedValue(listener)

      await expect(createProxyPayRequest(input())).rejects.toMatchObject({
        name: 'ServiceUnavailableError',
        statusCode: 503
      })
      expect(fetchDestinationMetadata).not.toHaveBeenCalled()
      expectNothingMinted()
    }
  )

  // 0.5% fee over a destination range of 1_000..1_000_000 msats.
  it.each([
    [1_006, 6, 1_000],
    [1_005_026, 5_026, 1_000_000]
  ])(
    'accepts %d msats, the gross amount that nets exactly a destination bound',
    async (amountMsats, fee, net) => {
      const invoice = walletReturns(
        signedInvoice({ msats: String(amountMsats) })
      )

      const result = await createProxyPayRequest(input({ amountMsats }))

      expect(result).toEqual({
        invoiceId: 'invoice-1',
        proxyPaymentId: 'proxy-payment-1',
        bolt11: invoice.bolt11,
        paymentHash: invoice.paymentHash
      })
      expect(prismaMock.proxyPayment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          grossAmountMsats: BigInt(amountMsats),
          serviceFeeMsats: BigInt(fee),
          destinationAmountMsats: BigInt(net),
          status: 'PENDING_INBOUND'
        })
      })
    }
  )

  it('invoices the exact msats when the amount is not a whole number of sats', async () => {
    const invoice = walletReturns(signedInvoice({ msats: '100999' }))

    await createProxyPayRequest(input({ amountMsats: 100_999 }))

    expect(makeInvoice).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountMsats: 100_999 })
    )
    expect(prismaMock.invoice.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bolt11: invoice.bolt11,
        paymentHash: invoice.paymentHash,
        amountSats: 100,
        amountMsats: BigInt(100_999),
        status: 'PENDING'
      })
    })
    expect(prismaMock.proxyPayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        serviceFeeMsats: BigInt(505),
        destinationAmountMsats: BigInt(100_494)
      })
    })
    // The intent is only a crash marker: it goes once the payment exists.
    expect(prismaMock.proxyInvoiceIntent.delete).toHaveBeenCalledWith({
      where: { id: 'intent-1' }
    })
  })

  describe('comment', () => {
    it.each([
      ['is one character over the allowance', 'x'.repeat(11), 10],
      ['is sent to a destination that advertises none', 'hi', undefined],
      ['is sent to a destination that allows zero characters', 'hi', 0]
    ])('is refused when it %s', async (_case, comment, commentAllowed) => {
      fetchDestinationMetadata.mockResolvedValue({
        tag: 'payRequest',
        callback: 'https://destination.example/cb',
        minSendable: 1_000,
        maxSendable: 1_000_000,
        metadata: '[]',
        commentAllowed
      })

      await expect(
        createProxyPayRequest(input({ comment }))
      ).rejects.toMatchObject({
        name: 'ValidationError',
        statusCode: 400,
        message: 'Comment exceeds the destination comment allowance'
      })
      expectNothingMinted()
    })

    it('is kept for the forward when it is exactly as long as the destination allows', async () => {
      walletReturns(signedInvoice({ msats: '100000' }))
      const comment = 'x'.repeat(10)

      await createProxyPayRequest(input({ comment }))

      expect(prismaMock.proxyPayment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ comment })
      })
      expect(prismaMock.invoice.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ comment, proxy: true })
        })
      })
    })
  })

  describe('an invoice the proxy wallet got wrong', () => {
    it('drops the stored intent and stores no invoice when the wallet fails to issue one', async () => {
      makeInvoice.mockRejectedValue(new Error('NWC request timed out'))

      await expect(createProxyPayRequest(input())).rejects.toThrow(
        'NWC request timed out'
      )
      expectIntentDropped()
      expectNothingStored()
    })

    it.each([
      [
        'is for a different amount',
        () => signedInvoice({ msats: '100001' }),
        'Proxy wallet returned an invoice with the wrong amount'
      ],
      [
        'carries another payment hash than the wallet reported',
        () => ({
          ...signedInvoice({ msats: '100000' }),
          paymentHash: 'd'.repeat(64)
        }),
        'Proxy wallet returned inconsistent payment hashes'
      ]
    ])(
      'answers 503, drops the stored intent and stores no payer invoice when it %s',
      async (_case, invoice, message) => {
        walletReturns(invoice())

        await expect(createProxyPayRequest(input())).rejects.toMatchObject({
          name: 'ServiceUnavailableError',
          statusCode: 503,
          message
        })
        expectIntentDropped()
        expectNothingStored()
      }
    )

    it('answers 503, drops the stored intent and stores no payer invoice when the wallet returns something that is not a BOLT11', async () => {
      walletReturns({ bolt11: 'lnbc1notaninvoice' })

      await expect(createProxyPayRequest(input())).rejects.toMatchObject({
        name: 'ServiceUnavailableError',
        statusCode: 503
      })
      expectIntentDropped()
      expectNothingStored()
    })
  })

  describe('a zap request', () => {
    it('is committed into the intent, the wallet invoice and the stored payment', async () => {
      const raw = signedZapRequest(100_000)
      const descriptionHash = createHash('sha256').update(raw).digest('hex')
      walletReturns(invoiceCommittingTo(descriptionHash, 100_000))

      const result = await createProxyPayRequest(input({ zapRequestJson: raw }))

      expect(result.proxyPaymentId).toBe('proxy-payment-1')
      expect(prismaMock.proxyInvoiceIntent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          descriptionHash,
          zapRequestJson: raw
        })
      })
      expect(makeInvoice).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ amountMsats: 100_000, descriptionHash })
      )
      expect(prismaMock.proxyPayment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          zapRequestJson: raw,
          // nostr-tools tags the verified event with a symbol; JSON drops it.
          zapRequest: expect.objectContaining(JSON.parse(raw))
        })
      })
    })

    it('is refused with 503 when the wallet invoice does not commit to it', async () => {
      walletReturns(signedInvoice({ msats: '100000' }))

      await expect(
        createProxyPayRequest(
          input({ zapRequestJson: signedZapRequest(100_000) })
        )
      ).rejects.toMatchObject({
        name: 'ServiceUnavailableError',
        message: 'Proxy wallet did not commit the zap request into the invoice'
      })
      expectIntentDropped()
      expectNothingStored()
    })

    it('is refused before anything is minted when no receipt signer is configured', async () => {
      getActiveProxyConfig.mockResolvedValue(
        proxyConfig({ receiptPrivateKey: null })
      )

      await expect(
        createProxyPayRequest(
          input({ zapRequestJson: signedZapRequest(100_000) })
        )
      ).rejects.toMatchObject({
        name: 'ValidationError',
        message: 'Zap receipts are not configured'
      })
      expectNothingMinted()
    })

    it('is refused before anything is minted when it was signed for another amount', async () => {
      await expect(
        createProxyPayRequest(
          input({ zapRequestJson: signedZapRequest(99_000) })
        )
      ).rejects.toMatchObject({
        name: 'ValidationError',
        message: 'Zap request amount does not match callback amount'
      })
      expectNothingMinted()
    })
  })
})
