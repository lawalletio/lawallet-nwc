import { randomBytes } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { swapRow, swapStore } from '@/tests/helpers/swap-store'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    rateLimit: { enabled: true }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountByPubkey: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/integrations/server', () => ({
  getIntegrationConfig: vi.fn(async () => ({
    enabled: true,
    configured: true,
    values: { wapu_api_key: 'k', bullbitcoin_api_key: 'k' }
  }))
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
vi.mock('@/lib/integrations/wapu', () => ({
  wapuProvider: vi.fn(() => provider),
  quoteUsdt: vi.fn()
}))
const watchUsdtDeposit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/integrations/usdt-chain', async original => ({
  ...(await original<typeof import('@/lib/integrations/usdt-chain')>()),
  watchUsdtDeposit
}))

import { POST } from '@/app/api/wallet/swaps/[id]/cancel/route'
import { getIntegrationConfig } from '@/lib/integrations/server'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { AuthenticationError } from '@/types/server/errors'

const cancel = (id = 's1') =>
  POST(
    createNextRequest(`http://localhost:3000/api/wallet/swaps/${id}/cancel`, {
      method: 'POST'
    }),
    createParamsPromise({ id })
  )

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(authenticate).mockResolvedValue({
    // Its own caller per test: cancels are limited per signed-in key.
    pubkey: randomBytes(32).toString('hex'),
    role: 'USER',
    method: 'jwt'
  } as never)
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as never)
  provider.status.mockResolvedValue({
    status: 'PENDING',
    providerStatus: 'Awaiting transfer'
  })
})

describe('POST /api/wallet/swaps/[id]/cancel', () => {
  it('cancels an unpaid order after the provider confirms it is still open', async () => {
    // Refreshed a moment ago: cancel must ask the provider anyway.
    const store = swapStore(swapRow({ updatedAt: new Date() }))

    const res = await cancel()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      id: 's1',
      status: 'CANCELED',
      providerStatus: 'Canceled by user',
      paidAt: null
    })
    expect(store.get().status).toBe('CANCELED')
    expect(provider.status).toHaveBeenCalledTimes(1)
    expect(provider.status).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: 'dep-1' })
    )
  })

  it('leaves the order alone, and the provider unasked, for a caller who is not signed in', async () => {
    const store = swapStore(swapRow())
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await cancel()

    expect(res.status).toBe(401)
    expect(store.get().status).toBe('PENDING')
    expect(provider.status).not.toHaveBeenCalled()
  })

  it.each([
    ['a swap that belongs to someone else', 's1', { id: 'user-2' }],
    ['an id that does not exist', 'missing', { id: 'user-1' }],
    ['a caller with no account', 's1', null]
  ])(
    'answers 404 without touching the order or the provider for %s',
    async (_label, id, account) => {
      const store = swapStore(swapRow())
      vi.mocked(resolveAccountByPubkey).mockResolvedValue(account as never)

      const res = await cancel(id)

      expect(res.status).toBe(404)
      expect(store.get().status).toBe('PENDING')
      expect(provider.status).not.toHaveBeenCalled()
    }
  )

  it('refuses to cancel an order already recorded as paid, without asking the provider', async () => {
    const paidAt = new Date()
    const store = swapStore(swapRow({ paidAt }))

    const res = await cancel()

    expect(res.status).toBe(409)
    expect(store.get()).toMatchObject({ status: 'PENDING', paidAt })
    expect(provider.status).not.toHaveBeenCalled()
  })

  it.each(['COMPLETED', 'FAILED', 'EXPIRED'])(
    'refuses to cancel a %s order and keeps that outcome',
    async status => {
      const store = swapStore(swapRow({ status }))

      const res = await cancel()

      expect(res.status).toBe(409)
      expect(store.get().status).toBe(status)
      expect(provider.status).not.toHaveBeenCalled()
    }
  )

  it('stores the transfer the provider already completed instead of canceling it', async () => {
    const store = swapStore(swapRow())
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed',
      externalId: 'tx-9',
      receiptUrl: 'https://wapu.example/receipt.png',
      paid: true
    })

    const res = await cancel()

    expect(res.status).toBe(409)
    expect(store.get()).toMatchObject({
      status: 'COMPLETED',
      externalId: 'tx-9',
      receiptUrl: 'https://wapu.example/receipt.png'
    })
    expect(store.get().paidAt).toBeInstanceOf(Date)
  })

  it('reports an order whose invoice already lapsed as expired, not canceled', async () => {
    const store = swapStore(
      swapRow({ expiresAt: new Date(Date.now() - 2 * 3600_000) })
    )

    const res = await cancel()

    expect(res.status).toBe(409)
    expect(store.get().status).toBe('EXPIRED')
  })

  it('answers a repeated cancel with the canceled order, asking the provider only once', async () => {
    const store = swapStore(swapRow())

    await cancel()
    const again = await cancel()

    expect(again.status).toBe(200)
    expect((await again.json()).status).toBe('CANCELED')
    expect(provider.status).toHaveBeenCalledTimes(1)
    expect(store.writes().filter(w => w.status === 'CANCELED')).toHaveLength(1)
  })

  // The provider's "paid, transfer in progress" answer (Wapu: "Sats received")
  // still reads as PENDING. Canceling it would stop the order being followed.
  it('refuses to cancel an order the provider says it has been paid for', async () => {
    const store = swapStore(swapRow())
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'Sats received',
      paid: true
    })

    const res = await cancel()

    expect(res.status).toBe(409)
    expect(store.get().status).toBe('PENDING')
    expect(store.get().paidAt).toBeInstanceOf(Date)
  })

  // A canceled order is not followed any more, so "we could not ask" must not
  // read as "nobody paid".
  it('answers 503 and leaves the order open when the provider cannot be asked', async () => {
    const store = swapStore(swapRow())
    provider.status.mockRejectedValue(new Error('timeout'))

    const res = await cancel()

    expect(res.status).toBe(503)
    expect(store.writes()).toEqual([])
  })

  it('answers 503 and leaves the order open when the provider integration is off', async () => {
    const store = swapStore(swapRow())
    vi.mocked(getIntegrationConfig).mockResolvedValueOnce({
      enabled: false,
      configured: true,
      values: {}
    } as never)

    const res = await cancel()

    expect(res.status).toBe(503)
    expect(store.writes()).toEqual([])
  })

  it('refuses to cancel while the provider sees a payment it has not settled', async () => {
    const store = swapStore(swapRow({ provider: 'bullbitcoin' }))
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'In progress',
      paid: false,
      payin: 'started'
    })

    const res = await cancel()

    expect(res.status).toBe(409)
    expect(store.get().status).toBe('PENDING')
  })

  it.each([
    [
      'a deposit seen on chain',
      swapRow({
        network: 'polygon',
        payinAddress: '0x' + 'a1'.repeat(20),
        payinWatch: {
          scannedTo: 100,
          txs: [{ id: '0xt:0', hash: '0xt', amount: 29.3, block: 98 }],
          confirmations: 3,
          caughtUp: true
        }
      })
    ],
    [
      'a pay-in the provider reported',
      swapRow({ providerStatus: 'In progress (payment on its way)' })
    ]
  ])(
    'refuses at once an order with %s, without asking anyone again',
    async (_label, row) => {
      const store = swapStore(row)

      const res = await cancel()

      expect(res.status).toBe(409)
      expect(store.get().status).toBe('PENDING')
      expect(provider.status).not.toHaveBeenCalled()
      expect(watchUsdtDeposit).not.toHaveBeenCalled()
    }
  )

  it('stops asking the provider when the same key keeps trying', async () => {
    swapStore(swapRow())
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'PROCESSING',
      payin: 'unknown'
    })

    const codes: number[] = []
    for (let i = 0; i < 6; i++) codes.push((await cancel()).status)

    expect(codes).toEqual([503, 503, 503, 503, 503, 429])
    expect(provider.status).toHaveBeenCalledTimes(5)
  })

  it('answers 503 and leaves the order open when the provider does not say whether it was paid', async () => {
    const store = swapStore(swapRow())
    provider.status.mockResolvedValue({
      status: 'PENDING',
      providerStatus: 'PROCESSING',
      payin: 'unknown'
    })

    const res = await cancel()

    expect(res.status).toBe(503)
    expect(store.get().status).toBe('PENDING')
  })

  it('cancels an unpaid order past the provider deadline', async () => {
    const store = swapStore(
      swapRow({ expiresAt: new Date(Date.now() - 60_000) })
    )
    provider.status.mockResolvedValue({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired'
    })

    const res = await cancel()

    expect(res.status).toBe(200)
    expect(store.get().status).toBe('CANCELED')
  })

  describe('for a USDT order', () => {
    const usdt = () =>
      swapRow({ network: 'polygon', payinAddress: '0x' + 'a1'.repeat(20) })

    it('refuses once the deposit was seen on chain, though the provider still waits for it', async () => {
      const store = swapStore(usdt())
      watchUsdtDeposit.mockResolvedValue({
        scannedTo: 100,
        txs: [{ id: '0xt:0', hash: '0xt', amount: 29.3, block: 98 }],
        confirmations: 3,
        caughtUp: true
      })

      const res = await cancel()

      expect(res.status).toBe(409)
      expect(store.get()).toMatchObject({
        status: 'PENDING',
        payinWatch: { txs: [{ hash: '0xt' }] }
      })
    })

    it('answers 503 and leaves the order open when the chain cannot be read', async () => {
      const store = swapStore(usdt())
      watchUsdtDeposit.mockRejectedValue(new Error('rate limited'))

      const res = await cancel()

      expect(res.status).toBe(503)
      expect(store.writes()).toEqual([])
    })

    it('cancels when neither the chain nor the provider saw a deposit', async () => {
      const store = swapStore(usdt())
      watchUsdtDeposit.mockResolvedValue({
        scannedTo: 100,
        txs: [],
        confirmations: 0,
        caughtUp: true
      })

      const res = await cancel()

      expect(res.status).toBe(200)
      expect(store.get().status).toBe('CANCELED')
    })

    // A long gap is read in parts: "nothing so far" is not "nothing".
    it('answers 503 and keeps the scan progress until the chain was read to its latest block', async () => {
      const store = swapStore(usdt())
      const partial = {
        scannedTo: 100,
        txs: [],
        confirmations: 0,
        caughtUp: false
      }
      watchUsdtDeposit.mockResolvedValue(partial)

      const res = await cancel()

      expect(res.status).toBe(503)
      expect(store.get()).toMatchObject({
        status: 'PENDING',
        payinWatch: partial
      })
    })
  })
})
