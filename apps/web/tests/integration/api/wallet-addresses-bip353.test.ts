import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { ConflictError, ServiceUnavailableError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { sensitive: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountByPubkey: vi.fn() }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: { ADDRESS_UPDATED: 'ADDRESS_UPDATED' },
  logActivity: { fireAndForget: vi.fn() }
}))
vi.mock('@/lib/silent-payments', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/silent-payments')>()),
  writeBip353Record: vi.fn()
}))

import * as spRoute from '@/app/api/wallet/addresses/[username]/silent-payment/route'
import * as bolt12Route from '@/app/api/wallet/addresses/[username]/bolt12-offer/route'
import * as usdtRoute from '@/app/api/wallet/addresses/[username]/usdt-polygon/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { writeBip353Record } from '@/lib/silent-payments'

const SP =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv'
// BOLT12 spec test vector (minimal offer).
const OFFER =
  'lno1pgx9getnwss8vetrw3hhyuckyypwa3eyt44h6txtxquqh7lz5djge4afgfjn7k4rgrkuag0jsd5xvxg'
const base = 'http://localhost:3000/api/wallet/addresses/alice'
const params = () => createParamsPromise({ username: 'alice' })

function stored(extra: Record<string, unknown> = {}) {
  vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
    username: 'alice',
    userId: 'user-1',
    silentPaymentAddress: null,
    bolt12Offer: null,
    ...extra
  } as any)
}

const putSp = (address: string) =>
  spRoute.PUT(
    createNextRequest(`${base}/silent-payment`, {
      method: 'PUT',
      body: { address }
    }),
    params()
  )
const delSp = () =>
  spRoute.DELETE(
    createNextRequest(`${base}/silent-payment`, { method: 'DELETE' }),
    params()
  )
const putOffer = (address: string) =>
  bolt12Route.PUT(
    createNextRequest(`${base}/bolt12-offer`, {
      method: 'PUT',
      body: { address }
    }),
    params()
  )
const delOffer = () =>
  bolt12Route.DELETE(
    createNextRequest(`${base}/bolt12-offer`, { method: 'DELETE' }),
    params()
  )

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(writeBip353Record).mockReset()
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER' as any,
    method: 'jwt'
  })
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)
  vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue({
    count: 1
  })
  stored()
})

describe('PUT /api/wallet/addresses/[username]/silent-payment', () => {
  it('publishes to DNS, then stores the address', async () => {
    const data = (await assertResponse(await putSp(SP), 200)) as {
      silentPaymentAddress: string
    }
    expect(data.silentPaymentAddress).toBe(SP)
    expect(writeBip353Record).toHaveBeenCalledWith(
      'alice',
      { sp: SP, lno: null },
      'silent_payments_enabled'
    )
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { username: 'alice', userId: 'user-1' },
      data: { silentPaymentAddress: SP }
    })
  })

  it('keeps a stored BOLT12 offer in the record', async () => {
    stored({ bolt12Offer: OFFER })
    await assertResponse(await putSp(SP), 200)
    expect(writeBip353Record).toHaveBeenCalledWith(
      'alice',
      { sp: SP, lno: OFFER },
      'silent_payments_enabled'
    )
  })

  it('401s when the caller has no account', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    await assertResponse(await putSp(SP), 401)
    expect(writeBip353Record).not.toHaveBeenCalled()
  })

  it('404s for an address the caller does not own', async () => {
    stored({ userId: 'someone-else' })
    await assertResponse(await putSp(SP), 404)
    expect(writeBip353Record).not.toHaveBeenCalled()
  })

  it('400s on an invalid checksum without touching DNS', async () => {
    await assertResponse(await putSp(SP.slice(0, -1) + 'q'), 400)
    expect(writeBip353Record).not.toHaveBeenCalled()
  })

  it('409s when the feature is disabled', async () => {
    vi.mocked(writeBip353Record).mockRejectedValue(
      new ConflictError('Silent payments are not enabled on this server')
    )
    await assertResponse(await putSp(SP), 409)
    expect(prismaMock.lightningAddress.updateMany).not.toHaveBeenCalled()
  })

  it('leaves the DB untouched when the DNS provider fails', async () => {
    vi.mocked(writeBip353Record).mockRejectedValue(
      new ServiceUnavailableError('Cloudflare: boom')
    )
    await assertResponse(await putSp(SP), 503)
    expect(prismaMock.lightningAddress.updateMany).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/wallet/addresses/[username]/silent-payment', () => {
  it('rewrites the record without sp and clears the address', async () => {
    stored({ silentPaymentAddress: SP, bolt12Offer: OFFER })
    await assertResponse(await delSp(), 200)
    // No feature gate on removal: either feature being on is enough.
    expect(writeBip353Record).toHaveBeenCalledWith(
      'alice',
      { sp: null, lno: OFFER },
      undefined
    )
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { username: 'alice', userId: 'user-1' },
      data: { silentPaymentAddress: null }
    })
  })

  it('is a no-op when nothing is set', async () => {
    await assertResponse(await delSp(), 200)
    expect(writeBip353Record).not.toHaveBeenCalled()
  })
})

describe('PUT /api/wallet/addresses/[username]/bolt12-offer', () => {
  it('normalizes a split offer, publishes it next to sp, then stores it', async () => {
    stored({ silentPaymentAddress: SP })
    const split = `${OFFER.slice(0, 30).toUpperCase()}+\n  ${OFFER.slice(30).toUpperCase()}`
    const data = (await assertResponse(await putOffer(split), 200)) as {
      bolt12Offer: string
    }
    expect(data.bolt12Offer).toBe(OFFER)
    expect(writeBip353Record).toHaveBeenCalledWith(
      'alice',
      { sp: SP, lno: OFFER },
      'bolt12_offers_enabled'
    )
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { username: 'alice', userId: 'user-1' },
      data: { bolt12Offer: OFFER }
    })
  })

  it('400s on a non-offer without touching DNS', async () => {
    await assertResponse(await putOffer('lnbc1notanoffer'), 400)
    await assertResponse(await putOffer('lno1bad-chars!'), 400)
    expect(writeBip353Record).not.toHaveBeenCalled()
  })

  it('409s when BOLT12 offers are disabled', async () => {
    vi.mocked(writeBip353Record).mockRejectedValue(
      new ConflictError('BOLT12 offers are not enabled on this server')
    )
    await assertResponse(await putOffer(OFFER), 409)
    expect(prismaMock.lightningAddress.updateMany).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/wallet/addresses/[username]/bolt12-offer', () => {
  it('drops lno from the record and clears the offer', async () => {
    stored({ bolt12Offer: OFFER })
    await assertResponse(await delOffer(), 200)
    expect(writeBip353Record).toHaveBeenCalledWith(
      'alice',
      { sp: null, lno: null },
      undefined
    )
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { username: 'alice', userId: 'user-1' },
      data: { bolt12Offer: null }
    })
  })
})

describe('BIP-353 write after the username changed hands', () => {
  it('404s and restores the record from the current row', async () => {
    vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue({
      count: 0
    })
    await assertResponse(await putSp(SP), 404)
    // The stale write went out first, then the new owner's (empty) set.
    expect(writeBip353Record).toHaveBeenLastCalledWith('alice', {
      sp: null,
      lno: null
    })
  })
})

describe('PUT/DELETE /api/wallet/addresses/[username]/usdt-polygon', () => {
  // EIP-55 spec vector.
  const USDT = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
  const put = (address: string) =>
    usdtRoute.PUT(
      createNextRequest(`${base}/usdt-polygon`, {
        method: 'PUT',
        body: { address }
      }),
      params()
    )

  it('stores a checksummed address without touching DNS', async () => {
    const data = await assertResponse(await put(USDT), 200)
    expect(data).toEqual({ username: 'alice', usdtPolygonAddress: USDT })
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { username: 'alice', userId: 'user-1' },
      data: { usdtPolygonAddress: USDT }
    })
    expect(writeBip353Record).not.toHaveBeenCalled()
  })

  it('accepts all-lowercase, rejects a broken checksum', async () => {
    await assertResponse(await put(USDT.toLowerCase()), 200)
    await assertResponse(await put(USDT.slice(0, -1) + 'D'), 400)
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledTimes(1)
  })

  it('404s when the username changed hands after the ownership check', async () => {
    vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue({
      count: 0
    })
    await assertResponse(await put(USDT), 404)
  })

  it("404s on someone else's address", async () => {
    stored({ userId: 'user-2' })
    await assertResponse(await put(USDT), 404)
  })

  it('clears it', async () => {
    const data = await assertResponse(
      await usdtRoute.DELETE(
        createNextRequest(`${base}/usdt-polygon`, { method: 'DELETE' }),
        params()
      ),
      200
    )
    expect(data).toEqual({ username: 'alice', usdtPolygonAddress: null })
  })
})
