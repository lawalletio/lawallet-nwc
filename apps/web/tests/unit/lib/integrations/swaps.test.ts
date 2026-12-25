// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { swapStore } from '@/tests/helpers/swap-store'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ isTest: true, isDevelopment: false }))
}))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() })
}))
const emit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))
const logActivity = vi.hoisted(() => vi.fn())
vi.mock('@/lib/activity-log', async original => ({
  ...(await original<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: logActivity }
}))
vi.mock('@/lib/integrations/server', () => ({
  getIntegrationConfig: vi.fn()
}))
const provider = vi.hoisted(() => ({
  quote: vi.fn(),
  createSell: vi.fn(),
  status: vi.fn(),
  test: vi.fn()
}))
vi.mock('@/lib/integrations/bullbitcoin', () => ({
  bullBitcoinProvider: vi.fn(() => provider)
}))
const quoteUsdt = vi.hoisted(() => vi.fn())
vi.mock('@/lib/integrations/wapu', () => ({
  wapuProvider: vi.fn(() => provider),
  quoteUsdt
}))
const watchUsdtDeposit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/integrations/usdt-chain', async importOriginal => ({
  ...(await importOriginal<object>()),
  watchUsdtDeposit
}))
vi.mock('@/lib/invoice-utils', () => ({
  extractAmountSats: vi.fn(),
  extractPaymentHash: vi.fn(),
  extractExpiry: vi.fn(() => new Date('2026-11-13T16:00:00Z'))
}))

import { createHash } from 'node:crypto'
import {
  cancelSwap,
  createSwap,
  listSwapsPage,
  markSwapPaid,
  quoteSwaps,
  quoteUsdtSwap,
  reconcilePendingSwaps,
  refreshSwap
} from '@/lib/integrations/swaps'
import { getIntegrationConfig } from '@/lib/integrations/server'
import { isClosedUnchecked } from '@/lib/integrations/swap-provider'
import {
  extractAmountSats,
  extractExpiry,
  extractPaymentHash
} from '@/lib/invoice-utils'

const on = {
  enabled: true,
  configured: true,
  values: { wapu_api_key: 'k', bullbitcoin_api_key: 'k' }
}
const off = { enabled: false, configured: true, values: {} }
const input = {
  provider: 'wapu' as const,
  amountArs: 20_000,
  destination: 'mi.alias.mp',
  holderName: 'Ana'
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  provider.quote.mockResolvedValue({
    sats: 10_000,
    arsPerBtc: 2e8,
    minArs: null
  })
  provider.createSell.mockResolvedValue({
    externalId: 'w1',
    bolt11: 'lnbc-invoice',
    amountSats: 10_100,
    providerStatus: 'Pending',
    expiresAt: null
  })
  vi.mocked(prismaMock.swap.create).mockImplementation((async ({
    data
  }: any) => ({ id: 's1', ...data })) as any)
})

describe('createSwap', () => {
  it('404s when the provider integration is off', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(off as any)
    await expect(createSwap('user-1', input)).rejects.toMatchObject({
      statusCode: 404
    })
    expect(provider.createSell).not.toHaveBeenCalled()
  })

  it('stores the invoice amount', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    vi.mocked(extractAmountSats).mockReturnValue(10_100)
    await createSwap('user-1', input)
    expect(prismaMock.swap.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        provider: 'wapu',
        externalId: 'w1',
        amountSats: 10_100,
        bolt11: 'lnbc-invoice'
      })
    })
  })

  it('guards the invoice against the order, not the preview', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    vi.mocked(extractAmountSats).mockReturnValue(10_101) // 1-sat rounding ok
    await createSwap('user-1', input)
    expect(provider.quote).not.toHaveBeenCalled()
    expect(prismaMock.swap.create).toHaveBeenCalled()
  })

  it.each([
    ['differs from the order', 10_000, 10_100],
    ['comes with no order amount', 10_100, 0]
  ])('refuses an invoice that %s', async (_, invoice, orderSats) => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    vi.mocked(extractAmountSats).mockReturnValue(invoice)
    provider.createSell.mockResolvedValueOnce({
      externalId: 'w1',
      bolt11: 'lnbc-invoice',
      amountSats: orderSats,
      providerStatus: 'Pending',
      expiresAt: null
    })
    await expect(createSwap('user-1', input)).rejects.toMatchObject({
      statusCode: 503
    })
    expect(prismaMock.swap.create).not.toHaveBeenCalled()
  })

  it('refuses an undecodable invoice', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    vi.mocked(extractAmountSats).mockReturnValue(null)
    await expect(createSwap('user-1', input)).rejects.toMatchObject({
      statusCode: 503
    })
  })
})

describe('createSwap on-chain', () => {
  const onchain = {
    ...input,
    provider: 'bullbitcoin' as const,
    destination: '0000003100010000000001',
    network: 'bitcoin' as const,
    payjoin: true
  }

  it('stores the deposit address and BIP21, no invoice', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.createSell.mockResolvedValueOnce({
      externalId: 'b1',
      payinAddress: 'bc1qdeposit',
      bip21: 'bitcoin:bc1qdeposit?amount=0.001&pj=https://pj',
      amountSats: 100_000,
      providerStatus: 'Pending',
      expiresAt: null
    })
    await createSwap('user-1', onchain)
    expect(provider.createSell).toHaveBeenCalledWith(
      expect.objectContaining({ network: 'bitcoin', payjoin: true })
    )
    expect(extractAmountSats).not.toHaveBeenCalled()
    expect(prismaMock.swap.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        network: 'bitcoin',
        payinAddress: 'bc1qdeposit',
        bip21: 'bitcoin:bc1qdeposit?amount=0.001&pj=https://pj',
        amountSats: 100_000
      })
    })
    const data = vi.mocked(prismaMock.swap.create).mock.calls[0][0].data
    expect(data).not.toHaveProperty('bolt11')
  })

  it('refuses a provider without on-chain pay-in', async () => {
    await expect(
      createSwap('user-1', { ...onchain, provider: 'wapu' })
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(provider.createSell).not.toHaveBeenCalled()
  })

  it('503s when the order has no address', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.createSell.mockResolvedValueOnce({
      externalId: 'b1',
      amountSats: 100_000,
      providerStatus: 'Pending',
      expiresAt: null
    })
    await expect(createSwap('user-1', onchain)).rejects.toMatchObject({
      statusCode: 503
    })
    expect(prismaMock.swap.create).not.toHaveBeenCalled()
  })
})

describe('createSwap USDT', () => {
  const usdt = { ...input, network: 'polygon' as const }

  it('stores the deposit address and USDT amount, no invoice', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.createSell.mockResolvedValueOnce({
      externalId: 'dep-3',
      payinAddress: '0xabc',
      amountUsdt: 7.13,
      amountSats: 0,
      providerStatus: 'FUNDING_ISSUED',
      expiresAt: null
    })
    await createSwap('user-1', usdt)
    expect(provider.createSell).toHaveBeenCalledWith(
      expect.objectContaining({ network: 'polygon' })
    )
    expect(prismaMock.swap.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: 'wapu',
        network: 'polygon',
        payinAddress: '0xabc',
        amountUsdt: 7.13,
        amountSats: 0
      })
    })
  })

  it('refuses USDT with Bull Bitcoin', async () => {
    await expect(
      createSwap('user-1', { ...usdt, provider: 'bullbitcoin' })
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(provider.createSell).not.toHaveBeenCalled()
  })

  it('503s when the order has neither sats nor USDT', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.createSell.mockResolvedValueOnce({
      externalId: 'dep-3',
      payinAddress: '0xabc',
      amountSats: 0,
      providerStatus: 'FUNDING_ISSUED',
      expiresAt: null
    })
    await expect(createSwap('user-1', usdt)).rejects.toMatchObject({
      statusCode: 503
    })
  })
})

describe('quoteUsdtSwap', () => {
  it('is null when Wapu is off, else Wapu’s USDT quote', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValueOnce(off as any)
    expect(await quoteUsdtSwap(20_000)).toBeNull()
    vi.mocked(getIntegrationConfig).mockResolvedValueOnce(on as any)
    quoteUsdt.mockResolvedValueOnce({ usdt: 14, arsPerUsdt: 1428, minArs: 1 })
    expect(await quoteUsdtSwap(20_000)).toEqual({
      usdt: 14,
      arsPerUsdt: 1428,
      minArs: 1
    })
    expect(quoteUsdt).toHaveBeenCalledWith('k', 20_000)
  })
})

describe('quoteSwaps', () => {
  it('quotes only enabled providers and isolates failures', async () => {
    vi.mocked(getIntegrationConfig).mockImplementation(
      async id => (id === 'wapu' ? on : off) as any
    )
    provider.quote.mockRejectedValueOnce(new Error('down'))
    expect(await quoteSwaps(20_000)).toEqual([
      {
        provider: 'wapu',
        sats: null,
        arsPerBtc: null,
        minArs: null,
        error: 'down'
      }
    ])
  })
})

/** Refreshes `row` and returns the row it leaves behind. */
async function refreshed(row: any) {
  const store = swapStore(row)
  await refreshSwap(row)
  return store.get(row.id)
}

describe('refreshSwap', () => {
  const swap = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'dep',
    network: 'lightning',
    amountArs: 20_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'Pending',
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any

  it('skips terminal and recently refreshed swaps', async () => {
    expect(await refreshSwap({ ...swap, status: 'COMPLETED' })).toMatchObject({
      status: 'COMPLETED'
    })
    expect(await refreshSwap({ ...swap, updatedAt: new Date() })).toMatchObject(
      { id: 's1' }
    )
    expect(provider.status).not.toHaveBeenCalled()
  })

  it('persists the provider status and the id of the transfer it names', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed',
      externalId: 'fiat-1',
      receiptUrl: 'https://r'
    })
    expect(await refreshed(swap)).toMatchObject({
      status: 'COMPLETED',
      providerStatus: 'Completed',
      externalId: 'fiat-1',
      receiptUrl: 'https://r'
    })
  })

  it('records payment the provider saw and keeps the earlier deadline', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    const sooner = new Date(Date.now() + 60_000)
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Sats received',
      paid: true,
      expiresAt: sooner
    })
    const row = await refreshed({
      ...swap,
      paidAt: null,
      expiresAt: new Date(Date.now() + 86_400_000)
    })
    expect(row).toMatchObject({ paidAt: expect.any(Date), expiresAt: sooner })
  })

  // Wapu needs it to tell when a transfer is late.
  it('tells the provider when the order was paid', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Transfer to be reviewed',
      paid: true
    })
    const paidAt = new Date(Date.now() - 5 * 3600_000)
    expect(await refreshed({ ...swap, paidAt })).toMatchObject({
      status: 'PENDING',
      paidAt,
      externalId: 'dep',
      receiptUrl: null
    })
    expect(provider.status).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: 'dep', paidAt })
    )
    expect(logActivity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ event: 'user.swap_needs_review' })
    )
  })

  it('expires an unpaid order whose invoice lapsed', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Awaiting transfer'
    })
    const lapsed = {
      ...swap,
      paidAt: null,
      expiresAt: new Date(Date.now() - 2 * 3600_000)
    }
    expect((await refreshed(lapsed)).status).toBe('EXPIRED')
    // On-chain: a transaction broadcast before the deadline may still be
    // confirming after it, so the provider decides.
    const onchain = await refreshed({ ...lapsed, network: 'bitcoin' })
    expect(onchain.status).toBe('PENDING')
    // Same for a USDT deposit.
    const usdt = await refreshed({ ...lapsed, network: 'polygon' })
    expect(usdt.status).toBe('PENDING')
    // Paid orders keep waiting on the provider, even past the invoice expiry.
    const paid = await refreshed({ ...lapsed, paidAt: new Date() })
    expect(paid.status).toBe('PENDING')
    // So does one whose payment the provider sees but has not settled.
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'In progress',
      payin: 'started'
    })
    expect((await refreshed(lapsed)).status).toBe('PENDING')
  })

  // The provider's deadline is not the invoice's: until that one is over, and
  // a while after, a wallet can still pay it.
  it.each([
    { invoice: 'can still be paid', ends: 3600_000, status: 'PENDING' },
    { invoice: 'ended a minute ago', ends: -60_000, status: 'PENDING' },
    { invoice: 'ended hours ago', ends: -2 * 3600_000, status: 'EXPIRED' }
  ])(
    'leaves an overdue order $status when its invoice $invoice',
    async ({ ends, status }) => {
      vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
      vi.mocked(extractExpiry).mockReturnValue(new Date(Date.now() + ends))
      const overdue = {
        ...swap,
        bolt11: 'lnbc',
        paidAt: null,
        expiresAt: new Date(Date.now() - 24 * 3600_000)
      }
      for (const answer of ['PENDING', 'EXPIRED']) {
        provider.status.mockResolvedValue({
          status: answer,
          providerStatus: answer
        })
        expect((await refreshed(overdue)).status).toBe(status)
      }
    }
  )

  // EXPIRED reads "we saw no payment", and ends the polling.
  it.each([
    { name: 'we hold the proof of', row: { paidAt: new Date() }, paid: false },
    { name: 'the provider reports', row: { paidAt: null }, paid: true }
  ])(
    'keeps following an order whose payment $name when the provider calls it expired',
    async ({ row, paid }) => {
      vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
      provider.status.mockResolvedValue({
        status: 'EXPIRED',
        providerStatus: 'Payment deadline expired',
        paid
      })

      expect(await refreshed({ ...swap, ...row })).toMatchObject({
        status: 'PENDING',
        providerStatus: 'Payment deadline expired',
        paidAt: expect.any(Date)
      })
      expect(logActivity).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          level: 'WARN',
          event: 'user.swap_needs_review',
          userId: 'u1',
          metadata: expect.objectContaining({ swapId: 's1' })
        })
      )
    }
  )

  it('tells the operator about such an order once, not on every poll', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired'
    })

    await refreshed({
      ...swap,
      paidAt: new Date(),
      providerStatus: 'Payment deadline expired'
    })

    expect(logActivity).not.toHaveBeenCalled()
  })
})

describe('refreshSwap — USDT deposit watch', () => {
  const ADDR = '0x' + 'a1b2c3d4e5'.repeat(4)
  const swap = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'fund-1',
    network: 'polygon',
    payinAddress: ADDR,
    payinWatch: null,
    amountArs: 50_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'FUNDING_ISSUED',
    paidAt: null,
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any
  const seen = {
    scannedTo: 100,
    txs: [{ id: '0xt:0', hash: '0xt', amount: 29.3, block: 98 }],
    confirmations: 3,
    caughtUp: true
  }

  beforeEach(() => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
  })

  it('stores a transfer seen on chain and tells open tabs', async () => {
    watchUsdtDeposit.mockResolvedValue(seen)
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'FUNDING_ISSUED'
    })
    const row = await refreshed(swap)
    expect(watchUsdtDeposit).toHaveBeenCalledWith(
      'polygon',
      ADDR,
      swap.createdAt.getTime(),
      null
    )
    expect(row).toMatchObject({ payinWatch: seen, paidAt: null })
    expect(emit).toHaveBeenCalled()
  })

  it('stays quiet when the scan moved on but saw nothing new', async () => {
    watchUsdtDeposit.mockResolvedValue({ ...seen, scannedTo: 120 })
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'FUNDING_ISSUED'
    })
    const row = await refreshed({ ...swap, payinWatch: seen })
    expect(row.payinWatch).toEqual({ ...seen, scannedTo: 120 })
    expect(emit).not.toHaveBeenCalled()
  })

  it('still shows the deposit while Wapu is unreachable', async () => {
    watchUsdtDeposit.mockResolvedValue(seen)
    provider.status.mockRejectedValue(new Error('Wapu: HTTP 502'))
    expect(await refreshed(swap)).toMatchObject({
      status: 'PENDING',
      payinWatch: seen
    })
    expect(emit).toHaveBeenCalled()
  })

  it('saves scan progress quietly while Wapu is down and nothing is new', async () => {
    watchUsdtDeposit.mockResolvedValue({ ...seen, scannedTo: 120 })
    provider.status.mockRejectedValue(new Error('Wapu: HTTP 502'))
    const row = await refreshed({ ...swap, payinWatch: seen })
    expect(row.payinWatch).toEqual({ ...seen, scannedTo: 120 })
    expect(emit).not.toHaveBeenCalled()
  })

  it('keeps the old watch when the RPC fails, and stops once paid', async () => {
    watchUsdtDeposit.mockRejectedValue(new Error('rate limited'))
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'USDT received',
      paid: true
    })
    expect(await refreshed({ ...swap, payinWatch: seen })).toMatchObject({
      payinWatch: seen,
      paidAt: expect.any(Date)
    })

    watchUsdtDeposit.mockClear()
    await refreshed({ ...swap, paidAt: new Date() })
    expect(watchUsdtDeposit).not.toHaveBeenCalled()
  })
})

// EXPIRED and CANCELED read "we saw no payment", and end the polling.
describe('closing an order as unpaid', () => {
  const usdt = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'fund-1',
    network: 'polygon',
    payinAddress: '0x' + 'a1b2c3d4e5'.repeat(4),
    payinWatch: null,
    amountArs: 50_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'FUNDING_ISSUED',
    paidAt: null,
    // Past the deadline by more than any order waits.
    expiresAt: new Date(Date.now() - 30 * 24 * 3600_000),
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any
  const lightning = { ...usdt, network: 'lightning', payinAddress: null }
  const empty = { scannedTo: 120, txs: [], confirmations: 0, caughtUp: true }
  const seen = {
    ...empty,
    txs: [{ id: '0xt:0', hash: '0xt', amount: 29.3, block: 98 }],
    confirmations: 23
  }
  const expiredByProvider = () =>
    provider.status.mockResolvedValue({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired'
    })
  const closers = [
    { who: 'the provider calls it expired', arrange: expiredByProvider },
    {
      who: 'the provider has been unreachable for too long',
      arrange: () => provider.status.mockRejectedValue(new Error('down'))
    },
    {
      who: 'the provider has been disabled for too long',
      arrange: () =>
        vi.mocked(getIntegrationConfig).mockResolvedValue(off as any)
    }
  ]

  beforeEach(() => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockReset()
    watchUsdtDeposit.mockReset()
  })

  describe.each(closers)('when $who', ({ arrange }) => {
    beforeEach(() => {
      arrange()
    })

    it('expires a USDT order whose address got nothing', async () => {
      watchUsdtDeposit.mockResolvedValue(empty)
      expect((await refreshed(usdt)).status).toBe('EXPIRED')
    })

    it('keeps an order with a transfer stored by an earlier check', async () => {
      watchUsdtDeposit.mockRejectedValue(new Error('rate limited'))
      expect(await refreshed({ ...usdt, payinWatch: seen })).toMatchObject({
        status: 'PENDING',
        payinWatch: seen
      })
    })

    it('keeps, and stores, a transfer first seen by this check', async () => {
      watchUsdtDeposit.mockResolvedValue(seen)
      expect(await refreshed(usdt)).toMatchObject({
        status: 'PENDING',
        payinWatch: seen
      })
    })

    it('keeps a transfer this check no longer lists', async () => {
      watchUsdtDeposit.mockResolvedValue(empty)
      const row = await refreshed({ ...usdt, payinWatch: seen })
      expect(row.status).toBe('PENDING')
      expect((row.payinWatch as any).txs).toEqual(seen.txs)
    })

    it('keeps an order whose address was not read up to the latest block', async () => {
      watchUsdtDeposit.mockResolvedValue({ ...empty, caughtUp: false })
      expect((await refreshed(usdt)).status).toBe('PENDING')
    })

    it('keeps an order whose address could not be read', async () => {
      watchUsdtDeposit.mockRejectedValue(new Error('rate limited'))
      expect((await refreshed(usdt)).status).toBe('PENDING')
    })

    it('keeps an order whose pay-in the provider reported as started', async () => {
      const row = await refreshed({
        ...lightning,
        providerStatus: 'In progress (payment on its way)'
      })
      expect(row.status).toBe('PENDING')
    })
  })

  it('keeps an order the provider calls expired with its pay-in started, now and on later polls', async () => {
    provider.status.mockResolvedValue({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired',
      payin: 'started'
    })
    const first = await refreshed(lightning)
    expect(first.status).toBe('PENDING')
    expect(logActivity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ event: 'user.swap_needs_review' })
    )

    expiredByProvider()
    for (let row = first, polls = 0; polls < 2; polls++) {
      row = await refreshed({
        ...row,
        updatedAt: new Date(Date.now() - 60_000)
      })
      expect(row.status).toBe('PENDING')
    }
    expect(logActivity).toHaveBeenCalledTimes(1)
  })

  it('keeps an order when the provider does not say whether it was paid', async () => {
    provider.status.mockResolvedValue({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired',
      payin: 'unknown'
    })
    const row = await refreshed(lightning)
    expect(row.status).toBe('PENDING')

    // Not a sign of a payment: once the provider says, it can be closed.
    expiredByProvider()
    expect((await refreshed({ ...row, updatedAt: new Date(0) })).status).toBe(
      'EXPIRED'
    )
  })

  it('does not take a transfer of zero for a payment', async () => {
    expiredByProvider()
    watchUsdtDeposit.mockResolvedValue({
      ...seen,
      txs: [{ ...seen.txs[0], amount: 0 }]
    })
    expect((await refreshed(usdt)).status).toBe('EXPIRED')
  })

  it.each(closers.slice(1))(
    'says nobody could check the order, and tells the operator, when $who',
    async ({ arrange }) => {
      arrange()

      const row = await refreshed(lightning)

      expect(row.status).toBe('EXPIRED')
      expect(isClosedUnchecked({ ...row, paidAt: null })).toBe(true)
      expect(logActivity).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          level: 'WARN',
          event: 'user.swap_needs_review',
          metadata: expect.objectContaining({ swapId: 's1' })
        })
      )
    }
  )
})

// The order was read while PENDING and closed before the answer came.
describe('a payment found on an order that was just closed as unpaid', () => {
  const read = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'dep',
    network: 'polygon',
    payinAddress: '0x' + 'a1b2c3d4e5'.repeat(4),
    payinWatch: null,
    amountArs: 20_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'Awaiting transfer',
    paidAt: null,
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any
  const empty = { scannedTo: 120, txs: [], confirmations: 0, caughtUp: true }
  const seen = {
    ...empty,
    txs: [{ id: '0xt:0', hash: '0xt', amount: 29.3, block: 98 }]
  }
  const unpaid = { status: 'PENDING', providerStatus: 'Awaiting transfer' }

  describe.each(['CANCELED', 'EXPIRED'])('%s', status => {
    const refreshClosed = async (answer: object | Error, scan: object) => {
      vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
      if (answer instanceof Error) provider.status.mockRejectedValue(answer)
      else provider.status.mockResolvedValue(answer)
      watchUsdtDeposit.mockResolvedValue(scan)
      const store = swapStore({ ...read, status, providerStatus: 'Closed' })
      await refreshSwap(read)
      return store.get()
    }

    it('reopens as paid when the provider reports the payment', async () => {
      expect(
        await refreshClosed(
          { ...unpaid, providerStatus: 'USDT received', paid: true },
          empty
        )
      ).toMatchObject({
        status: 'PENDING',
        providerStatus: 'USDT received',
        paidAt: expect.any(Date)
      })
    })

    it('reopens when the provider sees a pay-in it has not settled', async () => {
      expect(
        (await refreshClosed({ ...unpaid, payin: 'started' }, empty)).status
      ).toBe('PENDING')
    })

    it.each([
      ['the provider still waits for it', unpaid],
      ['the provider is down', new Error('down')]
    ])('reopens with the deposit seen on chain when %s', async (_, answer) => {
      const row = await refreshClosed(answer, seen)
      expect(row).toMatchObject({ status: 'PENDING', payinWatch: seen })
      expect(row.providerStatus).not.toBe('Closed')
    })

    it.each([
      ['nothing was paid', unpaid],
      ['the provider does not say', { ...unpaid, payin: 'unknown' }],
      ['the provider is down', new Error('down')]
    ])('stays closed when %s', async (_, answer) => {
      expect(await refreshClosed(answer, empty)).toMatchObject({
        status,
        providerStatus: 'Closed'
      })
    })
  })
})

describe('an order the provider fails after it was paid', () => {
  const swap = {
    id: 's1',
    userId: 'u1',
    provider: 'bullbitcoin',
    externalId: 'dep',
    network: 'lightning',
    bolt11: 'lnbc',
    amountArs: 20_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'In progress',
    paidAt: null,
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any
  const warned = () =>
    expect(logActivity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        level: 'WARN',
        event: 'user.swap_needs_review'
      })
    )

  it('ends as failed and tells the operator', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'FAILED',
      providerStatus: 'Canceled',
      paid: true
    })
    expect(await refreshed(swap)).toMatchObject({
      status: 'FAILED',
      paidAt: expect.any(Date)
    })
    warned()
  })

  it.each([
    { status: 'FAILED', providerStatus: 'Canceled' },
    { status: 'PENDING', providerStatus: 'Expired' }
  ])(
    'tells the operator, once, when the proof arrives and the provider says $providerStatus',
    async state => {
      const preimage = 'ab'.repeat(32)
      vi.mocked(extractPaymentHash).mockReturnValue(
        createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
      )
      const unproven = { ...swap, ...state }
      swapStore(unproven)
      expect(await markSwapPaid(unproven, preimage)).toMatchObject({
        status: state.status,
        paidAt: expect.any(Date)
      })
      // A repeated proof, read before the first one was stored.
      await markSwapPaid(unproven, preimage)
      warned()
      expect(vi.mocked(logActivity).mock.calls[0][0].message).toContain(
        `is "${state.providerStatus}"`
      )
    }
  )
})

describe('a transfer already recorded on another order', () => {
  const taken = Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002'
  })
  const swap = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'dep',
    network: 'lightning',
    amountArs: 20_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'Awaiting transfer',
    paidAt: null,
    // Long past the deadline: an order nobody paid would be closed.
    expiresAt: new Date(Date.now() - 48 * 3600_000),
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any

  beforeEach(() => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed',
      externalId: 'fiat-1',
      receiptUrl: 'https://r',
      paid: true
    })
  })

  it('keeps the order open as paid, without that transfer, and asks for a review once', async () => {
    const store = swapStore(swap)
    vi.mocked(prismaMock.swap.update).mockRejectedValueOnce(taken)

    await refreshSwap(swap)

    expect(store.get()).toMatchObject({
      status: 'PENDING',
      paidAt: expect.any(Date),
      externalId: 'dep',
      receiptUrl: null
    })
    expect(logActivity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ event: 'user.swap_needs_review' })
    )

    const next = { ...store.get(), updatedAt: new Date(0) }
    vi.mocked(prismaMock.swap.update).mockRejectedValueOnce(taken)
    await refreshSwap(next)
    expect(store.get().status).toBe('PENDING')
    expect(logActivity).toHaveBeenCalledTimes(1)
  })

  it('refuses to cancel it', async () => {
    const store = swapStore(swap)
    vi.mocked(prismaMock.swap.update).mockRejectedValueOnce(taken)
    await expect(cancelSwap(swap)).rejects.toMatchObject({ statusCode: 409 })
    expect(store.get()).toMatchObject({
      status: 'PENDING',
      paidAt: expect.any(Date)
    })
  })

  it('does not take any other database error for the provider being down', async () => {
    const store = swapStore(swap)
    vi.mocked(prismaMock.swap.update).mockRejectedValueOnce(new Error('db'))
    await expect(refreshSwap(swap)).rejects.toThrow('db')
    expect(store.get().status).toBe('PENDING')
  })
})

describe('markSwapPaid', () => {
  const preimage = 'ab'.repeat(32)
  const hash = createHash('sha256')
    .update(Buffer.from(preimage, 'hex'))
    .digest('hex')
  const swap = { id: 's1', bolt11: 'lnbc', paidAt: null } as any

  it('records payment when sha256(preimage) is the invoice hash', async () => {
    vi.mocked(extractPaymentHash).mockReturnValue(hash)
    swapStore(swap)
    expect((await markSwapPaid(swap, preimage)).paidAt).toBeInstanceOf(Date)
  })

  it('rejects a preimage for another invoice', async () => {
    vi.mocked(extractPaymentHash).mockReturnValue('00'.repeat(32))
    const store = swapStore(swap)
    await expect(markSwapPaid(swap, preimage)).rejects.toMatchObject({
      statusCode: 400
    })
    expect(store.writes()).toEqual([])
  })

  it('revives an expired or canceled order when a valid preimage arrives', async () => {
    vi.mocked(extractPaymentHash).mockReturnValue(hash)
    const canceled = { ...swap, status: 'CANCELED' }
    swapStore(canceled)
    expect(await markSwapPaid(canceled, preimage)).toMatchObject({
      status: 'PENDING',
      paidAt: expect.any(Date)
    })
  })

  it('refuses an on-chain order (no invoice to prove)', async () => {
    await expect(
      markSwapPaid({ ...swap, bolt11: null }, preimage)
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('is idempotent once paid', async () => {
    const paid = { ...swap, paidAt: new Date() }
    const store = swapStore(paid)
    expect(await markSwapPaid(paid, preimage)).toBe(paid)
    expect(store.writes()).toEqual([])
  })
})

describe('cancelSwap', () => {
  const swap = {
    id: 's1',
    userId: 'u1',
    provider: 'wapu',
    externalId: 'dep',
    amountArs: 20_000,
    status: 'PENDING',
    paidAt: null,
    receiptUrl: null,
    providerStatus: 'Awaiting transfer',
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
    updatedAt: new Date()
  } as any

  beforeEach(() => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    swapStore(swap)
  })

  it('cancels an unpaid order the provider still has open', async () => {
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Awaiting transfer'
    })
    const out = await cancelSwap(swap)
    // Asked the provider despite a fresh updatedAt (no throttle on cancel).
    expect(provider.status).toHaveBeenCalled()
    expect(out.status).toBe('CANCELED')
  })

  it('refuses once the provider has settled it', async () => {
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed'
    })
    await expect(cancelSwap(swap)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('refuses a paid order without asking the provider', async () => {
    await expect(
      cancelSwap({ ...swap, paidAt: new Date() })
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(provider.status).not.toHaveBeenCalled()
  })

  it('is idempotent', async () => {
    const canceled = { ...swap, status: 'CANCELED' }
    expect(await cancelSwap(canceled)).toBe(canceled)
  })
})

describe('live updates', () => {
  const pending = {
    id: 's1',
    userId: 'user-1',
    provider: 'wapu',
    externalId: 'dep',
    amountArs: 20_000,
    status: 'PENDING',
    receiptUrl: null,
    providerStatus: 'Pending',
    createdAt: new Date(),
    updatedAt: new Date(Date.now() - 60_000)
  } as any

  it('emits swaps:updated to the owner when the provider status moves', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed'
    })
    await refreshed(pending)
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'swaps:updated', userId: 'user-1' })
    )
  })

  it('stays quiet when nothing changed', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Pending'
    })
    await refreshed(pending)
    expect(emit).not.toHaveBeenCalled()
  })

  it('follows every recent pending swap, plus older ones not checked lately', async () => {
    vi.mocked(prismaMock.swap.findMany).mockResolvedValue([])
    await reconcilePendingSwaps()
    const where = (vi.mocked(prismaMock.swap.findMany).mock.calls[0][0] as any)
      .where
    expect(where.status).toBe('PENDING')
    expect(where.OR).toEqual([
      { createdAt: { gte: expect.any(Date) } },
      { updatedAt: { lt: expect.any(Date) } }
    ])
  })

  it('expires an unpaid order a day past its deadline when the provider is down', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue(on as any)
    provider.status.mockRejectedValue(new Error('provider down'))
    const stale = {
      ...pending,
      paidAt: null,
      updatedAt: new Date(Date.now() - 60_000)
    }
    const recent = await refreshed({
      ...stale,
      expiresAt: new Date(Date.now() - 3600_000)
    })
    expect(recent.status).toBe('PENDING')
    const old = await refreshed({
      ...stale,
      expiresAt: new Date(Date.now() - 25 * 3600_000)
    })
    expect(old).toMatchObject({
      status: 'EXPIRED',
      providerStatus: 'Expired (provider unreachable)'
    })
    // On-chain: a late transaction may still confirm for days, so it waits
    // two weeks — then leaves the reconcile batch like any other.
    const onchain = { ...stale, network: 'bitcoin' }
    const days = (n: number) => new Date(Date.now() - n * 24 * 3600_000)
    expect((await refreshed({ ...onchain, expiresAt: days(2) })).status).toBe(
      'PENDING'
    )
    expect((await refreshed({ ...onchain, expiresAt: days(15) })).status).toBe(
      'EXPIRED'
    )
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'swaps:updated', userId: 'user-1' })
    )
  })
})

describe('listSwapsPage', () => {
  it('pages newest-first and reports the total', async () => {
    vi.mocked(prismaMock.swap.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.swap.count).mockResolvedValue(23)
    const res = await listSwapsPage('user-1', 3, 10)
    expect(prismaMock.swap.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      orderBy: { createdAt: 'desc' },
      skip: 20,
      take: 10
    })
    expect(res).toEqual({ items: [], total: 23, page: 3, pageSize: 10 })
  })

  it('serializes an on-chain swap with no invoice or payment hash', async () => {
    const now = new Date()
    vi.mocked(prismaMock.swap.findMany).mockResolvedValue([
      {
        id: 's1',
        provider: 'bullbitcoin',
        network: 'bitcoin',
        externalId: 'b1',
        destination: '0000003100010000000001',
        holderName: null,
        amountArs: 20_000,
        amountSats: 100_000,
        bolt11: null,
        payinAddress: 'bc1qdeposit',
        bip21: 'bitcoin:bc1qdeposit?amount=0.001',
        status: 'PENDING',
        providerStatus: 'Pending',
        receiptUrl: null,
        expiresAt: null,
        paidAt: null,
        createdAt: now,
        updatedAt: now
      }
    ] as any)
    vi.mocked(prismaMock.swap.count).mockResolvedValue(1)
    const { items } = await listSwapsPage('user-1', 1, 10)
    expect(items[0]).toMatchObject({
      network: 'bitcoin',
      bolt11: null,
      paymentHash: null,
      payinAddress: 'bc1qdeposit'
    })
    expect(extractPaymentHash).not.toHaveBeenCalled()
  })
})
