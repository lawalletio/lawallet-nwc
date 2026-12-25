import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const state = vi.hoisted(() => ({ listenerEnabled: true, vault: true }))
const decryptProxySecret = vi.hoisted(() => vi.fn())
const publishZapReceipt = vi.hoisted(() => vi.fn())

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({ enabled: state.listenerEnabled }))
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/proxy/vault', () => ({
  isProxyVaultConfigured: () => state.vault,
  decryptProxySecret
}))
vi.mock('@/lib/proxy/nostr', () => ({ publishZapReceipt }))

import {
  getZapReceiptCapability,
  getZapReceiptSigner,
  publishInvoiceZapReceipt,
  reconcileInvoiceZapReceipts
} from '@/lib/nostr/zap-receipts'
import { eventBus } from '@/lib/events/event-bus'
import { logger } from '@/lib/logger'

const RECEIPT_PUBKEY = 'b'.repeat(64)
const signerConfig = {
  id: 'default',
  receiptNsecCiphertext: new Uint8Array([1, 2, 3]),
  receiptPubkey: RECEIPT_PUBKEY
}

function paidZap(overrides: Record<string, unknown> = {}) {
  return {
    id: 'invoice-1',
    status: 'PAID',
    bolt11: 'lnbc100n1payer',
    preimage: 'a'.repeat(64),
    paidAt: new Date('2026-08-03T12:00:00.000Z'),
    zapRequest: { kind: 9734, pubkey: 'c'.repeat(64), tags: [] },
    zapRequestJson: '{"kind":9734}',
    zapReceiptEventId: null,
    ...overrides
  }
}

/** Every write made to the invoice row, in order. */
const writes = () =>
  vi.mocked(prismaMock.invoice.updateMany).mock.calls.map(([args]) => args.data)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  state.listenerEnabled = true
  state.vault = true
  decryptProxySecret.mockReset()
  decryptProxySecret.mockReturnValue('1'.repeat(64))
  publishZapReceipt.mockReset()
  vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue(
    signerConfig as never
  )
  vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(paidZap() as never)
  vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 1 })
})

describe('the zap receipt signer', () => {
  it('is unavailable while the instance has no vault secret', async () => {
    state.vault = false

    await expect(getZapReceiptSigner()).resolves.toBeNull()
    expect(decryptProxySecret).not.toHaveBeenCalled()
  })

  it.each([
    ['there is no proxy configuration', null],
    [
      'no receipt key was generated',
      { ...signerConfig, receiptNsecCiphertext: null }
    ],
    [
      'the key has no public half stored',
      { ...signerConfig, receiptPubkey: null }
    ]
  ])('is unavailable when %s', async (_, config) => {
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue(
      config as never
    )

    await expect(getZapReceiptSigner()).resolves.toBeNull()
  })

  it('is unavailable, without throwing, when the stored key cannot be decrypted', async () => {
    decryptProxySecret.mockImplementation(() => {
      throw new Error('Unsupported state or unable to authenticate data')
    })

    await expect(getZapReceiptSigner()).resolves.toBeNull()
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'nip57.receipt_signer_unavailable'
    )
  })

  it('stops NIP-57 from being advertised, with no receipt pubkey, when the key cannot be decrypted', async () => {
    decryptProxySecret.mockImplementation(() => {
      throw new Error('bad vault secret')
    })

    await expect(getZapReceiptCapability()).resolves.toEqual({
      lud21: true,
      nip57: false,
      receiptPubkey: null,
      reason: 'The zap receipt signer is not available.'
    })
  })
})

describe('publishInvoiceZapReceipt', () => {
  it.each([
    ['does not exist', null],
    ['is not paid yet', paidZap({ status: 'PENDING' })],
    ['is expired', paidZap({ status: 'EXPIRED' })],
    ['is not a zap', paidZap({ zapRequest: null, zapRequestJson: null })],
    ['lost the signed zap request text', paidZap({ zapRequestJson: null })],
    ['already has a receipt', paidZap({ zapReceiptEventId: 'e'.repeat(64) })]
  ])('publishes nothing for an invoice that %s', async (_, invoice) => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(invoice as never)

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe('skipped')

    expect(publishZapReceipt).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
  })

  it('waits, without taking the lease, while the signer is unavailable', async () => {
    state.vault = false

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe(
      'not-ready'
    )

    expect(publishZapReceipt).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
  })

  it('does not publish a second receipt when another worker holds the lease', async () => {
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 0 })

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe('skipped')

    expect(publishZapReceipt).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('records a relay failure, frees the lease and retries no sooner than ten minutes later', async () => {
    publishZapReceipt.mockRejectedValue(new Error('all relays rejected'))
    const before = Date.now()

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe(
      'not-ready'
    )

    const [claim, failure] = writes()
    expect(claim.zapReceiptLeaseOwner).toEqual(expect.any(String))
    expect(failure).toMatchObject({
      zapReceiptError: 'all relays rejected',
      zapReceiptLeaseOwner: null,
      zapReceiptLeaseExpiresAt: null
    })
    const retryAt = (failure.zapReceiptNextRetryAt as Date).getTime()
    expect(retryAt).toBeGreaterThanOrEqual(before + 10 * 60 * 1000)
    // No receipt id is stored, so the invoice stays eligible for the retry.
    expect(failure).not.toHaveProperty('zapReceiptEventId')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('only clears the lease it took itself after a failure', async () => {
    publishZapReceipt.mockRejectedValue(new Error('timeout'))

    await publishInvoiceZapReceipt('invoice-1')

    const [claim, failure] = vi
      .mocked(prismaMock.invoice.updateMany)
      .mock.calls.map(([args]) => args)
    expect(failure.where).toEqual({
      id: 'invoice-1',
      zapReceiptLeaseOwner: claim.data.zapReceiptLeaseOwner
    })
  })

  it('stores a failure that is not an Error, cut to what the column holds', async () => {
    publishZapReceipt.mockRejectedValue('x'.repeat(5000))

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe(
      'not-ready'
    )

    expect(writes()[1].zapReceiptError).toBe('x'.repeat(2000))
  })

  it('does not announce a receipt whose lease was taken over while publishing', async () => {
    publishZapReceipt.mockResolvedValue({
      event: { id: 'e'.repeat(64) },
      json: '{"kind":9735}'
    })
    vi.mocked(prismaMock.invoice.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe('skipped')

    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('dates the receipt at publication when the invoice has no settlement time', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      paidZap({ paidAt: null }) as never
    )
    publishZapReceipt.mockResolvedValue({
      event: { id: 'e'.repeat(64) },
      json: '{"kind":9735}'
    })
    const before = Math.floor(Date.now() / 1000)

    await expect(publishInvoiceZapReceipt('invoice-1')).resolves.toBe(
      'published'
    )

    const { createdAtSeconds } = publishZapReceipt.mock.calls[0][0]
    expect(createdAtSeconds).toBeGreaterThanOrEqual(before)
    expect(createdAtSeconds).toBeLessThanOrEqual(before + 5)
  })
})

describe('reconcileInvoiceZapReceipts', () => {
  it('retries nothing while NIP-57 is unavailable', async () => {
    state.listenerEnabled = false
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      { id: 'invoice-1' }
    ] as never)

    await expect(reconcileInvoiceZapReceipts()).resolves.toBe(0)

    expect(publishZapReceipt).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
  })

  it('reports zero when no receipt is waiting', async () => {
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([])

    await expect(reconcileInvoiceZapReceipts()).resolves.toBe(0)
    expect(publishZapReceipt).not.toHaveBeenCalled()
  })

  it('counts only the receipts that were published, and one relay failure does not stop the others', async () => {
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      { id: 'invoice-1' },
      { id: 'invoice-2' },
      { id: 'invoice-3' }
    ] as never)
    vi.mocked(prismaMock.invoice.findUnique).mockImplementation(((args: {
      where: { id: string }
    }) => Promise.resolve(paidZap({ id: args.where.id }))) as never)
    publishZapReceipt.mockImplementation(
      async ({ payerInvoice }: { payerInvoice: string }) => ({
        event: { id: 'e'.repeat(64) },
        json: `{"bolt11":"${payerInvoice}"}`
      })
    )
    publishZapReceipt.mockRejectedValueOnce(new Error('relay closed'))

    await expect(reconcileInvoiceZapReceipts()).resolves.toBe(2)

    expect(publishZapReceipt).toHaveBeenCalledTimes(3)
    const failed = writes().filter(
      data => 'zapReceiptError' in data && data.zapReceiptError
    )
    expect(failed).toHaveLength(1)
  })
})
