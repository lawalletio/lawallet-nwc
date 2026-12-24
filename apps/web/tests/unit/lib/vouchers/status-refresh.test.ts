import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// DNS is the only network seam replaced: the requests go through
// node:http(s) and are answered by MSW, so the SSRF decision, the timeout and
// the body parsing all run for real.
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))

// A named import of `request` escapes MSW unless it is read off the module
// object: see the helper.
vi.mock('node:https', async original =>
  (await import('@/tests/helpers/msw-builtins')).interceptable(
    await original<typeof import('node:https')>()
  )
)
vi.mock('node:http', async original =>
  (await import('@/tests/helpers/msw-builtins')).interceptable(
    await original<typeof import('node:http')>()
  )
)

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { sensitive: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountByPubkey: vi.fn() }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))

import {
  fetchVoucherStatus,
  refreshVoucherAtService
} from '@/lib/vouchers/status'
import { POST as Refresh } from '@/app/api/wallet/vouchers/[id]/refresh/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'

const PUBLIC_IP = '93.184.216.34'
const CLAIM = 'https://coupons.example/api/coupons/claim'
const REFRESH = 'https://coupons.example/api/coupons/refresh'
const NONCE = 'hcLPDzERvvHzS4Vn0OLbAQ'

type Responder = () => Response | Promise<Response>

const check = () => fetchVoucherStatus({ claimUrl: CLAIM, nonce: NONCE })

/** Makes the coupon service answer, and counts how often it was asked. */
function service(respond: Responder) {
  const asked = { count: 0 }
  server.use(
    http.get(CLAIM, () => {
      asked.count++
      return respond()
    })
  )
  return asked
}

/** Shortens the 10 s upstream timeout so a silent service is cheap to test. */
function shortTimeout() {
  const real = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(40))
}

beforeEach(() => {
  resetPrismaMock()
  lookup.mockReset()
  lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }])
  vi.stubEnv('NODE_ENV', 'production')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('fetchVoucherStatus', () => {
  it('reports a claim with its dates, asking the service for exactly this nonce', async () => {
    let asked: URL | undefined
    server.use(
      http.get(CLAIM, ({ request }) => {
        asked = new URL(request.url)
        return HttpResponse.json({
          status: 'claimed',
          claimedAt: 1767225600,
          expiresAt: '2027-01-01T00:00:00Z',
          merchant: 'ignored'
        })
      })
    )

    await expect(check()).resolves.toEqual({
      status: 'CLAIMED',
      claimedAt: new Date(1767225600_000),
      expiresAt: new Date('2027-01-01T00:00:00Z')
    })
    expect(asked?.searchParams.get('nonce')).toBe(NONCE)
  })

  it.each([
    ['a word this build does not know', { status: 'redeemed' }],
    ['a known word in the wrong case', { status: 'CLAIMED' }],
    ['a number', { status: 7 }],
    ['null', { status: null }],
    ['nothing', {}]
  ])(
    'reports no status, rather than guessing one, when the service says %s',
    async (_label, body) => {
      service(() => HttpResponse.json(body))

      await expect(check()).resolves.toEqual({
        status: null,
        claimedAt: null,
        expiresAt: null
      })
    }
  )

  it('drops a date it cannot read instead of inventing one', async () => {
    service(() =>
      HttpResponse.json({ status: 'minted', expiresAt: 'next week' })
    )

    await expect(check()).resolves.toEqual({
      status: 'MINTED',
      claimedAt: null,
      expiresAt: null
    })
  })

  it('gives up on an answer larger than 64 KB without reporting a status', async () => {
    service(() =>
      HttpResponse.json({ status: 'claimed', padding: 'x'.repeat(70_000) })
    )

    await expect(check()).rejects.toThrow(
      'Coupon service response is too large'
    )
  })

  it.each([
    ['a private address', [{ address: '10.0.0.5', family: 4 }]],
    ['the cloud metadata address', [{ address: '169.254.169.254', family: 4 }]],
    [
      'a public address and a loopback one',
      [
        { address: PUBLIC_IP, family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    ],
    ['no address at all', []]
  ])(
    'never sends the nonce when the service hostname resolves to %s',
    async (_label, addresses) => {
      lookup.mockResolvedValue(addresses)
      const asked = service(() => HttpResponse.json({ status: 'claimed' }))

      await expect(check()).rejects.toMatchObject({ statusCode: 503 })
      expect(asked.count).toBe(0)
    }
  )

  it('reaches a coupon service on localhost in development without a DNS lookup', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const local = 'http://localhost:4000/api/coupons/claim'
    server.use(http.get(local, () => HttpResponse.json({ status: 'voided' })))

    await expect(
      fetchVoucherStatus({ claimUrl: local, nonce: NONCE })
    ).resolves.toMatchObject({ status: 'VOIDED' })
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('refreshVoucherAtService', () => {
  const swap = () =>
    refreshVoucherAtService({
      refreshUrl: REFRESH,
      nonce: NONCE,
      idempotencyKey: 'transfer-1'
    })

  it('posts the old nonce under the idempotency key and returns the replacement', async () => {
    const posted: unknown[] = []
    server.use(
      http.post(REFRESH, async ({ request }) => {
        posted.push({
          body: await request.json(),
          key: request.headers.get('idempotency-key')
        })
        return HttpResponse.json({
          nonce: 'replacement-nonce',
          couponId: 'coupon-1',
          expiresAt: 1767225600,
          voucher: { id: 'e'.repeat(64) },
          name: '20% off',
          coupon: { kind: 'percent', value: 20 }
        })
      })
    )

    await expect(swap()).resolves.toEqual({
      nonce: 'replacement-nonce',
      couponId: 'coupon-1',
      expiresAt: new Date(1767225600_000),
      voucher: { id: 'e'.repeat(64) },
      name: '20% off',
      description: null,
      image: null,
      benefit: { kind: 'percent', value: 20 }
    })
    expect(posted).toEqual([{ body: { nonce: NONCE }, key: 'transfer-1' }])
  })

  it.each<[string, Responder, string]>([
    [
      'hands back the nonce it was given',
      () => HttpResponse.json({ nonce: NONCE }),
      'Coupon service did not return a replacement nonce'
    ],
    [
      'answers without a nonce',
      () => HttpResponse.json({ couponId: 'coupon-1' }),
      'Coupon service returned an unrecognized refresh response'
    ],
    [
      'answers with a blank nonce',
      () => HttpResponse.json({ nonce: '   ' }),
      'Coupon service returned an unrecognized refresh response'
    ],
    [
      'fails with a nonce in the error body',
      () => HttpResponse.json({ nonce: 'replacement-nonce' }, { status: 500 }),
      'Coupon service responded 500'
    ],
    [
      'drops the connection',
      () => HttpResponse.error(),
      'Could not reach the coupon service'
    ]
  ])(
    'returns no replacement nonce when the service %s',
    async (_label, respond, message) => {
      server.use(http.post(REFRESH, respond))

      await expect(swap()).rejects.toMatchObject({ statusCode: 503, message })
    }
  )
})

// The route that persists what `fetchVoucherStatus` reports, wired to the
// real module: what matters is the row, not the thrown error.
describe('POST /api/wallet/vouchers/[id]/refresh against a misbehaving service', () => {
  const voucher = {
    id: 'voucher-1',
    nonce: NONCE,
    couponId: null,
    name: '20% off',
    description: null,
    imageUrl: null,
    merchantPubkey: 'c'.repeat(64),
    servicePubkey: 'd'.repeat(64),
    claimUrl: CLAIM,
    mintUrl: null,
    metadata: null,
    voucherEvent: null,
    status: 'MINTED',
    expiresAt: null,
    claimedAt: null,
    statusCheckedAt: null,
    depositedBy: 'd'.repeat(64),
    createdAt: new Date('2026-01-01T00:00:00Z')
  }

  const refresh = () =>
    Refresh(
      createNextRequest(
        'http://localhost:3000/api/wallet/vouchers/voucher-1/refresh',
        { method: 'POST' }
      ),
      createParamsPromise({ id: 'voucher-1' })
    )

  beforeEach(() => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: 'a'.repeat(64),
      role: 'USER',
      method: 'jwt'
    } as never)
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'user-1'
    } as never)
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(voucher as never)
    vi.mocked(prismaMock.voucher.findUnique).mockResolvedValue(voucher as never)
    vi.mocked(prismaMock.voucher.updateMany).mockResolvedValue({
      count: 1
    } as never)
  })

  it.each<[string, Responder]>([
    [
      'fails while claiming the coupon is spent',
      () => HttpResponse.json({ status: 'claimed' }, { status: 500 })
    ],
    [
      'does not know the code',
      () => HttpResponse.json({ status: 'voided' }, { status: 404 })
    ],
    ['answers a web page', () => HttpResponse.text('<html>claimed</html>')],
    ['answers a list', () => HttpResponse.json(['claimed'])],
    [
      'answers a claim whose date is not a date',
      () => HttpResponse.json({ status: 'claimed', claimedAt: { seconds: 1 } })
    ],
    ['drops the connection', () => HttpResponse.error()]
  ])(
    'answers 503 and leaves the voucher spendable when the service %s',
    async (_label, respond) => {
      service(respond)

      const res = await refresh()

      expect(res.status).toBe(503)
      expect(prismaMock.voucher.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.voucher.update).not.toHaveBeenCalled()
    }
  )

  it('answers 503 and leaves the voucher spendable when the service never answers', async () => {
    shortTimeout()
    service(() => new Promise<Response>(() => {}))

    const res = await refresh()

    expect(res.status).toBe(503)
    expect(prismaMock.voucher.updateMany).not.toHaveBeenCalled()
  })

  // Correct behaviour: 503 like every other upstream failure. Today the
  // oversized-body error is an untyped Error, so the route answers 500.
  it.fails(
    'answers 503 when the service answer is larger than 64 KB',
    async () => {
      service(() =>
        HttpResponse.json({ status: 'claimed', padding: 'x'.repeat(70_000) })
      )

      const res = await refresh()

      expect(res.status).toBe(503)
    }
  )

  // Correct behaviour: 503. Today the raw DNS error escapes and the route
  // answers 500.
  it.fails(
    'answers 503 when the service hostname cannot be looked up',
    async () => {
      lookup.mockRejectedValue(
        Object.assign(new Error('getaddrinfo ENOTFOUND coupons.example'), {
          code: 'ENOTFOUND'
        })
      )

      const res = await refresh()

      expect(res.status).toBe(503)
    }
  )

  it('keeps the stored status, and only notes the check, when the service reports an unknown one', async () => {
    service(() =>
      HttpResponse.json({ status: 'redeemed', claimedAt: 1767225600 })
    )

    const res = await refresh()

    expect(res.status).toBe(200)
    expect((await res.json()).voucher.status).toBe('MINTED')
    const [write] = vi.mocked(prismaMock.voucher.updateMany).mock.calls
    expect((write[0] as { data: unknown }).data).toMatchObject({
      status: 'MINTED',
      claimedAt: null,
      statusCheckedAt: expect.any(Date)
    })
  })
})
