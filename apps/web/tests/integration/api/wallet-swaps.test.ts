// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }),
  withRequestLogging: (fn: any) => fn,
  getCurrentReqId: vi.fn(() => undefined)
}))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { sensitive: {}, auth: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn(),
  requireUserId: vi.fn()
}))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))
vi.mock('@/lib/integrations/server', () => ({
  getIntegrationConfig: vi.fn(async () => ({
    enabled: false,
    configured: false,
    values: {}
  }))
}))

vi.mock('@/lib/integrations/bullbitcoin', async importActual => ({
  ...(await importActual<object>()),
  getBullOrderSummary: vi.fn()
}))
vi.mock('@/lib/integrations/alias', async importActual => ({
  ...(await importActual<object>()),
  lookupAlias: vi.fn()
}))

import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { POST } from '@/app/api/wallet/swaps/route'
import { POST as PostOnchain } from '@/app/api/wallet/swaps/onchain/route'
import { POST as PostUsdt } from '@/app/api/wallet/swaps/usdt/route'
import { GET as QuoteUsdt } from '@/app/api/wallet/swaps/usdt/quote/route'
import { GET as GetOne } from '@/app/api/wallet/swaps/[id]/route'
import { GET as Alias } from '@/app/api/wallet/alias/[query]/route'
import { GET as Receipt } from '@/app/api/wallet/swaps/[id]/receipt/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { requireUserId, resolveAccountByPubkey } from '@/lib/auth/account'
import { NotFoundError } from '@/types/server/errors'
import { getIntegrationConfig } from '@/lib/integrations/server'
import { getBullOrderSummary } from '@/lib/integrations/bullbitcoin'
import { lookupAlias } from '@/lib/integrations/alias'

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(getIntegrationConfig).mockResolvedValue({
    enabled: false,
    configured: false,
    values: {}
  } as any)
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  } as any)
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)
  vi.mocked(requireUserId).mockResolvedValue('user-1')
})

describe('POST /api/wallet/swaps', () => {
  it('404s when the provider is not enabled', async () => {
    const res = await POST(
      createNextRequest('http://localhost:3000/api/wallet/swaps', {
        method: 'POST',
        body: { provider: 'wapu', amountArs: 20000, destination: 'mi.alias.mp' }
      })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.swap.create).not.toHaveBeenCalled()
  })

  it('validates the bank destination', async () => {
    const res = await POST(
      createNextRequest('http://localhost:3000/api/wallet/swaps', {
        method: 'POST',
        body: { provider: 'wapu', amountArs: 20000, destination: 'no' }
      })
    )
    expect(res.status).toBe(400)
  })
})

describe('POST /api/wallet/swaps/onchain', () => {
  const CBU = '0000003100010000000001'
  const url = 'http://localhost:3000/api/wallet/swaps/onchain'

  it('places a Bull Bitcoin on-chain order and returns the deposit', async () => {
    vi.mocked(getIntegrationConfig).mockResolvedValue({
      enabled: true,
      configured: true,
      values: { bullbitcoin_api_key: 'k' }
    } as any)
    let params: Record<string, unknown> = {}
    server.use(
      http.post('https://api.bullbitcoin.com/ak/api-recipients', () =>
        HttpResponse.json({
          result: { elements: [{ recipientId: 'r1', claveUniform: CBU }] }
        })
      ),
      http.post(
        'https://api.bullbitcoin.com/ak/api-orders',
        async ({ request }) => {
          params = ((await request.json()) as { params: never }).params
          return HttpResponse.json({
            result: {
              element: {
                orderId: 'b1',
                bitcoinAddress: 'bc1qdeposit',
                bip21URI: 'bitcoin:bc1qdeposit?amount=0.001&pj=https://pj',
                payinAmount: 0.001,
                payinCurrency: 'BTC',
                orderStatus: 'In progress'
              }
            }
          })
        }
      )
    )
    vi.mocked(prismaMock.swap.create).mockImplementation((async ({
      data
    }: any) => ({
      id: 's1',
      status: 'PENDING',
      receiptUrl: null,
      paidAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      bolt11: null,
      ...data
    })) as any)

    const res = await PostOnchain(
      createNextRequest(url, {
        method: 'POST',
        body: { amountArs: 20000, destination: CBU, payjoin: true }
      })
    )
    expect(res.status).toBe(201)
    expect(params).toMatchObject({
      bitcoinNetwork: 'bitcoin',
      usePayjoin: true,
      fiatAmount: 20000
    })
    expect(await res.json()).toMatchObject({
      provider: 'bullbitcoin',
      network: 'bitcoin',
      bolt11: null,
      paymentHash: null,
      payinAddress: 'bc1qdeposit',
      bip21: 'bitcoin:bc1qdeposit?amount=0.001&pj=https://pj',
      amountSats: 100_000
    })
  })

  it('404s for a caller without an account', async () => {
    vi.mocked(requireUserId).mockRejectedValueOnce(
      new NotFoundError('User not found')
    )
    const res = await PostOnchain(
      createNextRequest(url, {
        method: 'POST',
        body: { amountArs: 20000, destination: CBU }
      })
    )
    expect(res.status).toBe(404)
  })

  it('404s when Bull Bitcoin is not enabled', async () => {
    const res = await PostOnchain(
      createNextRequest(url, {
        method: 'POST',
        body: { amountArs: 20000, destination: CBU }
      })
    )
    expect(res.status).toBe(404)
  })
})

describe('USDT cash-out (Wapu)', () => {
  const WAPU = 'https://be-prod.wapu.app'
  const url = 'http://localhost:3000/api/wallet/swaps/usdt'
  const wapuOn = () =>
    vi.mocked(getIntegrationConfig).mockResolvedValue({
      enabled: true,
      configured: true,
      values: { wapu_api_key: 'k' }
    } as any)

  it('places a USDT-funded order and returns the deposit', async () => {
    wapuOn()
    let tentative: Record<string, unknown> = {}
    server.use(
      http.post(
        `${WAPU}/transactions/direct-fiat/tentatives`,
        async ({ request }) => {
          tentative = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({ uuid: 't-1', total_amount_usdt: 14.2 })
        }
      ),
      http.post(`${WAPU}/transactions/direct-fiat/tentatives/t-1/funding`, () =>
        HttpResponse.json({
          funding_transaction_id: 'dep-1',
          address_destination: '0xa1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5',
          total_amount_usdt: 14.2,
          status: 'FUNDING_ISSUED'
        })
      )
    )
    vi.mocked(prismaMock.swap.create).mockImplementation((async ({
      data
    }: any) => ({
      id: 's1',
      status: 'PENDING',
      receiptUrl: null,
      paidAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      bolt11: null,
      bip21: null,
      ...data
    })) as any)

    const res = await PostUsdt(
      createNextRequest(url, {
        method: 'POST',
        body: {
          amountArs: 20000,
          destination: 'mi.alias.mp',
          holderName: 'Ana',
          network: 'arbitrum'
        }
      })
    )
    expect(res.status).toBe(201)
    expect(tentative).toMatchObject({
      amount_ars: 20000,
      alias: 'mi.alias.mp',
      funding_method: 'USDT',
      network: 'ARBITRUM'
    })
    expect(await res.json()).toMatchObject({
      provider: 'wapu',
      network: 'arbitrum',
      payinAddress: '0xa1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5',
      amountUsdt: 14.2,
      amountSats: 0,
      bolt11: null
    })
  })

  it('404s for a caller without an account', async () => {
    vi.mocked(requireUserId).mockRejectedValueOnce(
      new NotFoundError('User not found')
    )
    const res = await PostUsdt(
      createNextRequest(url, {
        method: 'POST',
        body: {
          amountArs: 20000,
          destination: 'mi.alias.mp',
          network: 'polygon'
        }
      })
    )
    expect(res.status).toBe(404)
  })

  it('rejects a network Wapu does not take USDT on', async () => {
    wapuOn()
    const res = await PostUsdt(
      createNextRequest(url, {
        method: 'POST',
        body: { amountArs: 20000, destination: 'mi.alias.mp', network: 'tron' }
      })
    )
    expect(res.status).toBe(400)
    expect(prismaMock.swap.create).not.toHaveBeenCalled()
  })

  it('404s when Wapu is not enabled', async () => {
    const res = await PostUsdt(
      createNextRequest(url, {
        method: 'POST',
        body: {
          amountArs: 20000,
          destination: 'mi.alias.mp',
          network: 'polygon'
        }
      })
    )
    expect(res.status).toBe(404)
    const quote = await QuoteUsdt(
      createNextRequest(`${url}/quote?amountArs=20000`)
    )
    expect(quote.status).toBe(404)
  })

  it('quotes USDT for an ARS amount, on any network', async () => {
    wapuOn()
    let calls = 0
    server.use(
      http.post(`${WAPU}/transactions/tentative-amount`, () => {
        calls++
        return HttpResponse.json({ total_amount: 14.2 })
      })
    )
    await QuoteUsdt(createNextRequest(`${url}/quote?amountArs=20000`))
    const res = await QuoteUsdt(
      createNextRequest(`${url}/quote?amountArs=20000&network=ethereum`)
    )
    expect(calls).toBe(2)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      usdt: 14.2,
      arsPerUsdt: 20000 / 14.2,
      minArs: 10000
    })
  })
})

describe('GET /api/wallet/swaps/[id]', () => {
  it('scopes the lookup to the caller and hides other users’ swaps', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue(null)
    const res = await GetOne(
      createNextRequest('http://localhost:3000/api/wallet/swaps/s1'),
      createParamsPromise({ id: 's1' })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.swap.findFirst).toHaveBeenCalledWith({
      where: { id: 's1', userId: 'user-1' }
    })
  })
})

describe('GET /api/wallet/alias/[query]', () => {
  it('404s when the alias integration is off', async () => {
    const res = await Alias(
      createNextRequest('http://localhost:3000/api/wallet/alias/mi.alias.mp'),
      createParamsPromise({ query: 'mi.alias.mp' })
    )
    expect(res.status).toBe(404)
  })
})

describe('GET /api/wallet/swaps/[id]/receipt', () => {
  const bull = {
    id: 's1',
    userId: 'user-1',
    provider: 'bullbitcoin',
    externalId: 'bb-1',
    destination: '0000003100010000000001',
    holderName: 'Ana',
    amountArs: 50000,
    amountSats: 44567,
    bolt11: 'lnbc-invalid',
    status: 'COMPLETED',
    paidAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date()
  }
  const get = () =>
    Receipt(
      createNextRequest('http://localhost:3000/api/wallet/swaps/s1/receipt'),
      createParamsPromise({ id: 's1' })
    )

  it('returns a PDF for an on-chain swap (no invoice)', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue({
      ...bull,
      bolt11: null,
      network: 'bitcoin',
      payinAddress: 'bc1qdeposit'
    } as any)
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
  })

  it('returns a PDF for the owner’s completed Bull Bitcoin swap', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue(bull as any)
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toContain(
      'comprobante-bullbitcoin-bb-1.pdf'
    )
    expect(prismaMock.swap.findFirst).toHaveBeenCalledWith({
      where: { id: 's1', userId: 'user-1' }
    })
  })

  it('409s until the transfer completes and 404s for other providers', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue({
      ...bull,
      status: 'PENDING'
    } as any)
    expect((await get()).status).toBe(409)
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue({
      ...bull,
      provider: 'wapu'
    } as any)
    expect((await get()).status).toBe(404)
  })

  it('uses Bull Bitcoin’s live order and the alias lookup for the shareable receipt', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue(bull as any)
    vi.mocked(getIntegrationConfig).mockResolvedValue({
      enabled: true,
      configured: true,
      values: { bullbitcoin_api_key: 'k', alias_api_url: 'https://alias' }
    } as any)
    vi.mocked(getBullOrderSummary).mockResolvedValue({
      orderNumber: 12345,
      completedAt: '2026-11-14T12:00:00Z'
    })
    vi.mocked(lookupAlias).mockResolvedValue({
      cvu: bull.destination,
      alias: 'ana.mp',
      bank: 'Mercado Pago',
      owners: [{ name: 'Ana', cuit: '20-1-1' }]
    } as any)
    const res = await Receipt(
      createNextRequest(
        'http://localhost:3000/api/wallet/swaps/s1/receipt?variant=share'
      ),
      createParamsPromise({ id: 's1' })
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(
      'filename="comprobante-12345.pdf"'
    )
    expect(getBullOrderSummary).toHaveBeenCalledWith('k', 'bb-1')
    expect(lookupAlias).toHaveBeenCalledWith('https://alias', bull.destination)
  })

  it('still issues the receipt when Bull Bitcoin is unreachable', async () => {
    vi.mocked(prismaMock.swap.findFirst).mockResolvedValue(bull as any)
    vi.mocked(getIntegrationConfig).mockResolvedValue({
      enabled: true,
      configured: true,
      values: { bullbitcoin_api_key: 'k', alias_api_url: 'https://alias' }
    } as any)
    vi.mocked(getBullOrderSummary).mockRejectedValue(new Error('down'))
    vi.mocked(lookupAlias).mockRejectedValue(new Error('down'))
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(
      'comprobante-bullbitcoin-bb-1.pdf'
    )
  })
})
