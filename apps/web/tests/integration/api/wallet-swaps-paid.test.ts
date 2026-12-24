import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { signedInvoice } from '@/tests/helpers/bolt11'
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
const emit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))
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

import { POST } from '@/app/api/wallet/swaps/[id]/paid/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { AuthenticationError } from '@/types/server/errors'

const invoice = signedInvoice({ sats: 10_100 })
const order = (overrides: Record<string, unknown> = {}) =>
  swapRow({ bolt11: invoice.bolt11, ...overrides })

const paid = (body: unknown, id = 's1') =>
  POST(
    createNextRequest(`http://localhost:3000/api/wallet/swaps/${id}/paid`, {
      method: 'POST',
      body
    }),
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

describe('POST /api/wallet/swaps/[id]/paid', () => {
  it('records the payment when the preimage is the one of the order invoice', async () => {
    const store = swapStore(order())

    const res = await paid({ preimage: invoice.preimage })

    expect(res.status).toBe(200)
    expect(store.get().paidAt).toBeInstanceOf(Date)
    expect(await res.json()).toMatchObject({
      id: 's1',
      status: 'PENDING',
      paymentHash: invoice.paymentHash,
      paidAt: store.get().paidAt!.toISOString()
    })
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'swaps:updated', userId: 'user-1' })
    )
    // The preimage is the proof; the provider is not consulted.
    expect(provider.status).not.toHaveBeenCalled()
  })

  it('records nothing for a caller who is not signed in', async () => {
    const store = swapStore(order())
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await paid({ preimage: invoice.preimage })

    expect(res.status).toBe(401)
    expect(store.get().paidAt).toBeNull()
  })

  it.each([
    ['a swap that belongs to someone else', 's1', { id: 'user-2' }],
    ['an id that does not exist', 'missing', { id: 'user-1' }],
    ['a caller with no account', 's1', null]
  ])(
    'answers 404 and records nothing for %s, even with the right preimage',
    async (_label, id, account) => {
      const store = swapStore(order())
      vi.mocked(resolveAccountByPubkey).mockResolvedValue(account as never)

      const res = await paid({ preimage: invoice.preimage }, id)

      expect(res.status).toBe(404)
      expect(store.get().paidAt).toBeNull()
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['belongs to another invoice', { preimage: signedInvoice().preimage }],
    ['is not 32 bytes of hex', { preimage: 'paid-i-promise' }],
    ['is missing', {}]
  ])(
    'neither records a payment nor reopens a canceled order when the preimage %s',
    async (_label, body) => {
      const store = swapStore(order({ status: 'CANCELED' }))

      const res = await paid(body)

      expect(res.status).toBe(400)
      expect(store.get()).toMatchObject({ status: 'CANCELED', paidAt: null })
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it('acknowledges a second report of the same payment without recording it again', async () => {
    const store = swapStore(order())

    const first = await (await paid({ preimage: invoice.preimage })).json()
    const again = await paid({ preimage: invoice.preimage })

    expect(again.status).toBe(200)
    expect((await again.json()).paidAt).toBe(first.paidAt)
    expect(store.writes()).toHaveLength(1)
  })

  it.each(['CANCELED', 'EXPIRED'])(
    'reopens a %s order once a valid preimage proves it was paid',
    async status => {
      const store = swapStore(order({ status }))

      const res = await paid({ preimage: invoice.preimage })

      expect(res.status).toBe(200)
      expect(store.get().status).toBe('PENDING')
      expect(store.get().paidAt).toBeInstanceOf(Date)
    }
  )

  // The provider reported the payment first, and a cancel or expiry got in.
  it.each(['CANCELED', 'EXPIRED'])(
    'reopens a %s order that already carries a payment date',
    async status => {
      const paidAt = new Date('2026-01-02T03:04:05Z')
      const store = swapStore(
        order({ status, paidAt, providerStatus: 'Canceled by user' })
      )

      const res = await paid({ preimage: invoice.preimage })

      expect(res.status).toBe(200)
      // The status of the closed order goes too: it would read as the provider's.
      expect(store.get()).toMatchObject({
        status: 'PENDING',
        paidAt,
        providerStatus: null
      })
    }
  )

  it.each(['COMPLETED', 'FAILED'])(
    'keeps the outcome the provider settled on when the proof arrives for a %s order',
    async status => {
      const store = swapStore(order({ status }))

      const res = await paid({ preimage: invoice.preimage })

      expect(res.status).toBe(200)
      expect(store.get().status).toBe(status)
      expect(store.get().paidAt).toBeInstanceOf(Date)
    }
  )

  it('refuses a preimage for an on-chain order, which has no invoice to prove', async () => {
    const store = swapStore(
      swapRow({ network: 'bitcoin', payinAddress: 'bc1qdeposit' })
    )

    const res = await paid({ preimage: invoice.preimage })

    expect(res.status).toBe(400)
    expect(store.get().paidAt).toBeNull()
  })
})
