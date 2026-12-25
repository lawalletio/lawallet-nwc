import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { swapRow, swapStore } from '@/tests/helpers/swap-store'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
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

import { GET } from '@/app/api/wallet/swaps/[id]/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'

const get = (id = 's1') =>
  GET(
    createNextRequest(`http://localhost:3000/api/wallet/swaps/${id}`),
    createParamsPromise({ id })
  )

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  } as never)
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as never)
})

describe('GET /api/wallet/swaps/[id]', () => {
  it('returns the caller’s pending swap with the outcome the provider now reports', async () => {
    const store = swapStore(swapRow())
    provider.status.mockResolvedValue({
      status: 'COMPLETED',
      providerStatus: 'Completed',
      externalId: 'tx-9',
      receiptUrl: 'https://wapu.example/receipt.png',
      paid: true
    })

    const res = await get()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      id: 's1',
      status: 'COMPLETED',
      externalId: 'tx-9',
      receiptUrl: 'https://wapu.example/receipt.png',
      amountArs: 20_000,
      paidAt: store.get().paidAt!.toISOString()
    })
    expect(store.get().status).toBe('COMPLETED')
  })

  it.each([
    ['a swap that belongs to someone else', { id: 'user-2' }],
    ['a caller with no account', null]
  ])(
    'answers 404 without asking the provider for %s',
    async (_label, account) => {
      swapStore(swapRow())
      vi.mocked(resolveAccountByPubkey).mockResolvedValue(account as never)

      const res = await get()

      expect(res.status).toBe(404)
      expect(provider.status).not.toHaveBeenCalled()
    }
  )

  it('still shows the swap as pending and unpaid when the provider cannot be reached', async () => {
    const store = swapStore(
      swapRow({ expiresAt: new Date(Date.now() - 3600_000) })
    )
    provider.status.mockRejectedValue(new Error('timeout'))

    const res = await get()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'PENDING', paidAt: null })
    expect(store.get()).toMatchObject({ status: 'PENDING', paidAt: null })
  })

  it('returns a settled swap as stored, without asking the provider again', async () => {
    swapStore(swapRow({ status: 'COMPLETED', paidAt: new Date() }))

    const res = await get()

    expect(res.status).toBe(200)
    expect((await res.json()).status).toBe('COMPLETED')
    expect(provider.status).not.toHaveBeenCalled()
  })
})
