import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createCardFixture,
  createCardDesignFixture,
  createUserFixture
} from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { AuthenticationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { auth: {}, cardScan: {}, sensitive: {}, default: {} }
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn()
}))

vi.mock('@/lib/user', () => ({
  createNewUser: vi.fn()
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

vi.mock('@/lib/card-payments/attempts', () => ({
  claimCardTap: vi.fn(async () => true)
}))

vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'https://test.com')
}))

import { GET as GetOtc } from '@/app/api/cards/otc/[otc]/route'
import { POST as ActivateOtc } from '@/app/api/cards/otc/[otc]/activate/route'
import newOTC from '@/app/api/cards/[id]/scan/cb/actions/new-otc'
import { logger } from '@/lib/logger'
import { authenticate } from '@/lib/auth/unified-auth'
import { createNewUser } from '@/lib/user'
import { getSettings } from '@/lib/settings'

const mockPubkey = 'a'.repeat(64)

function mockAuth(pubkey: string = mockPubkey) {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as any,
    method: 'nip98'
  })
}

function mockAuthReject() {
  vi.mocked(authenticate).mockRejectedValue(new AuthenticationError('no auth'))
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/cards/otc/[otc]', () => {
  it('returns card by OTC', async () => {
    const design = createCardDesignFixture()
    const card = {
      ...createCardFixture({ otc: 'abc123' }),
      design,
      user: { pubkey: mockPubkey }
    }
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(card as any)

    const req = createNextRequest('/api/cards/otc/abc123')
    const res = await GetOtc(req, createParamsPromise({ otc: 'abc123' }))
    const body: any = await assertResponse(res, 200)

    expect(body.id).toBe(card.id)
  })

  it('returns 404 when OTC not found', async () => {
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null)

    const req = createNextRequest('/api/cards/otc/nonexistent')
    const res = await GetOtc(req, createParamsPromise({ otc: 'nonexistent' }))

    expect(res.status).toBe(404)
  })

  it('does not include sensitive NTAG424 data', async () => {
    const design = createCardDesignFixture()
    const card = {
      ...createCardFixture(),
      design,
      user: { pubkey: mockPubkey }
    }
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(card as any)

    const req = createNextRequest('/api/cards/otc/abc123')
    const res = await GetOtc(req, createParamsPromise({ otc: 'abc123' }))
    const body: any = await assertResponse(res, 200)

    expect(body.ntag424).toBeUndefined()
  })
})

describe('POST /api/cards/otc/[otc]/activate', () => {
  it('activates card for authenticated user', async () => {
    mockAuth()
    const user = createUserFixture({
      pubkey: mockPubkey,
      lightningAddresses: [{ username: 'alice', isPrimary: true }]
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as any)
    const card = createCardFixture({ otc: 'abc123' })
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(card as any)
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({
      count: 1
    } as any)
    vi.mocked(getSettings).mockResolvedValue({ domain: 'test.com' })

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))
    const body: any = await assertResponse(res, 200)

    expect(body).toMatchObject({
      userId: user.id,
      lightningAddress: 'alice@test.com'
    })
    // One conditional statement pairs the card AND burns the OTC, re-asserting
    // against the live row that the code is unused and the card is free.
    // `kind: 'SIMPLE'` — the master designation never travels with the card.
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: {
        id: card.id,
        otc: 'abc123',
        blockedAt: null,
        OR: [{ userId: null }, { userId: user.id }]
      },
      data: { userId: user.id, kind: 'SIMPLE', otc: null }
    })
  })

  it('refuses a card that already belongs to another user (409)', async () => {
    mockAuth()
    const user = createUserFixture({
      pubkey: mockPubkey,
      lightningAddresses: []
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as any)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      createCardFixture({ otc: 'abc123', userId: 'someone-else' }) as any
    )

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))

    expect(res.status).toBe(409)
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('refuses a blocked card without creating an account (409)', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      createCardFixture({ otc: 'abc123', blockedAt: new Date() }) as any
    )

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))

    expect(res.status).toBe(409)
    expect(createNewUser).not.toHaveBeenCalled()
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
  })

  it('creates no account for a new caller the card will refuse', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      createCardFixture({ otc: 'abc123', userId: 'someone-else' }) as any
    )

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))

    expect(res.status).toBe(409)
    expect(createNewUser).not.toHaveBeenCalled()
  })

  it('refuses an OTC that was consumed in the meantime (409)', async () => {
    // Replay / race: the snapshot still shows the code, the live row doesn't.
    mockAuth()
    const user = createUserFixture({
      pubkey: mockPubkey,
      lightningAddresses: []
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as any)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      createCardFixture({ otc: 'abc123', userId: null }) as any
    )
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({
      count: 0
    } as any)

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))

    expect(res.status).toBe(409)
  })

  it('creates user if not existing', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)
    const newUser = createUserFixture({
      pubkey: mockPubkey,
      lightningAddresses: []
    })
    vi.mocked(createNewUser).mockResolvedValue(newUser as any)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      createCardFixture() as any
    )
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({
      count: 1
    } as any)
    vi.mocked(getSettings).mockResolvedValue({ domain: 'test.com' })

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))
    await assertResponse(res, 200)

    expect(createNewUser).toHaveBeenCalledWith(mockPubkey)
  })

  it('rejects unauthenticated request', async () => {
    mockAuthReject()

    const req = createNextRequest('/api/cards/otc/abc123/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'abc123' }))

    expect(res.status).toBe(401)
  })

  // A consumed code no longer matches any card, so a replay ends here too:
  // the caller must not be told a card was activated, nor get an account.
  it('404s an unknown or already used OTC without creating an account', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null)

    const req = createNextRequest('/api/cards/otc/bad-otc/activate', {
      method: 'POST'
    })
    const res = await ActivateOtc(req, createParamsPromise({ otc: 'bad-otc' }))

    expect(res.status).toBe(404)
    expect(createNewUser).not.toHaveBeenCalled()
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
  })
})

describe('scan/cb new-otc action', () => {
  it('never writes the OTC to the log', async () => {
    vi.mocked(prismaMock.card.update).mockResolvedValue({} as any)

    const res = await newOTC(
      createNextRequest('/api/cards/card-1/scan/cb'),
      { id: 'card-1', ntag424Cid: 'cid-1' },
      5
    )
    const { otc } = (await res.json()) as { otc: string }

    expect(otc).toMatch(/^[a-f0-9]{32}$/)
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(otc)
  })
})
