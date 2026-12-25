import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { auth: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))
vi.mock('@/lib/integrations/server', () => ({
  getIntegrationConfig: vi.fn()
}))
const { bull, wapu } = vi.hoisted(() => ({
  bull: { quote: vi.fn() },
  wapu: { quote: vi.fn() }
}))
vi.mock('@/lib/integrations/bullbitcoin', () => ({
  bullBitcoinProvider: vi.fn(() => bull)
}))
vi.mock('@/lib/integrations/wapu', () => ({
  wapuProvider: vi.fn(() => wapu),
  quoteUsdt: vi.fn()
}))

import { GET } from '@/app/api/wallet/swaps/quote/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { rateLimit } from '@/lib/middleware/rate-limit'
import { getIntegrationConfig } from '@/lib/integrations/server'
import {
  AuthenticationError,
  TooManyRequestsError
} from '@/types/server/errors'

const quote = (query = '?amountArs=20000') =>
  GET(createNextRequest(`http://localhost:3000/api/wallet/swaps/quote${query}`))

const enabled = (on: boolean) =>
  vi.mocked(getIntegrationConfig).mockResolvedValue({
    enabled: on,
    configured: true,
    values: { wapu_api_key: 'k', bullbitcoin_api_key: 'k' }
  } as never)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(rateLimit).mockResolvedValue(undefined as never)
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  } as never)
  enabled(true)
  bull.quote.mockResolvedValue({ sats: 10_000, arsPerBtc: 2e8, minArs: 5000 })
  wapu.quote.mockResolvedValue({
    sats: 10_200,
    arsPerBtc: 1.96e8,
    minArs: null
  })
})

describe('GET /api/wallet/swaps/quote', () => {
  it('quotes every enabled provider and reports a failing one without hiding the other', async () => {
    wapu.quote.mockRejectedValue(new Error('Wapu is down'))

    const res = await quote()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      { provider: 'bullbitcoin', sats: 10_000, arsPerBtc: 2e8, minArs: 5000 },
      {
        provider: 'wapu',
        sats: null,
        arsPerBtc: null,
        minArs: null,
        error: 'Wapu is down'
      }
    ])
    expect(bull.quote).toHaveBeenCalledWith(20_000)
  })

  it('returns an empty list, asking nobody for a price, when no provider is enabled', async () => {
    enabled(false)

    const res = await quote()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
    expect(bull.quote).not.toHaveBeenCalled()
    expect(wapu.quote).not.toHaveBeenCalled()
  })

  it.each([
    [
      'is not signed in',
      401,
      () =>
        vi
          .mocked(authenticate)
          .mockRejectedValue(new AuthenticationError('Authentication required'))
    ],
    [
      'is over the rate limit',
      429,
      () =>
        vi
          .mocked(rateLimit)
          .mockRejectedValue(
            new TooManyRequestsError('Too many requests', { retryAfter: 30 })
          )
    ]
  ])(
    'asks no provider for a price when the caller %s',
    async (_label, status, refuse) => {
      refuse()

      const res = await quote()

      expect(res.status).toBe(status)
      expect(bull.quote).not.toHaveBeenCalled()
      expect(wapu.quote).not.toHaveBeenCalled()
    }
  )

  it.each([
    '',
    '?amountArs=0',
    '?amountArs=-500',
    '?amountArs=mucho',
    '?amountArs=100000001'
  ])(
    'answers 400 without asking a provider for the query "%s"',
    async query => {
      const res = await quote(query)

      expect(res.status).toBe(400)
      expect(bull.quote).not.toHaveBeenCalled()
      expect(wapu.quote).not.toHaveBeenCalled()
    }
  )
})
