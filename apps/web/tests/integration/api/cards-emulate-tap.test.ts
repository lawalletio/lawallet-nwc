import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createNtag424Fixture } from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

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

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'https://api.example.com')
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

import { POST } from '@/app/api/cards/[id]/emulate-tap/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Role } from '@/lib/auth/permissions'

const CALLER_PUBKEY = 'c'.repeat(64)
const CALLER_ID = 'caller-1'

/** Authenticate as `role` (optionally through a device token) owning CALLER_ID. */
function mockCaller(role: Role, deviceToken = false) {
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: CALLER_PUBKEY,
    role,
    method: 'jwt',
    ...(deviceToken && { deviceToken: true, scopes: ['cards:write'] })
  } as any)
  vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
    user: { id: CALLER_ID, pubkey: CALLER_PUBKEY, role }
  } as any)
}

function emulate() {
  return POST(
    createNextRequest('/api/cards/card-1/emulate-tap', {
      method: 'POST',
      body: {}
    }),
    createParamsPromise({ id: 'card-1' })
  )
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: 'x'
  } as any)
})

describe('POST /api/cards/[id]/emulate-tap', () => {
  it('returns the signed p/c for the next counter, without any keys', async () => {
    mockCaller(Role.ADMIN)
    const ntag424 = createNtag424Fixture({ ctr: 7 })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({ ntag424 } as any)

    const req = createNextRequest('/api/cards/card-1/emulate-tap', {
      method: 'POST',
      body: {}
    })
    const res = await POST(req, createParamsPromise({ id: 'card-1' }))
    const body: any = await assertResponse(res, 200)

    expect(body.ctr).toBe(8) // server counter + 1
    expect(body.p).toMatch(/^[A-F0-9]{32}$/)
    expect(body.c).toMatch(/^[A-F0-9]{16}$/)
    // The exact URL a physical card emits, on the instance's API host.
    expect(body.url).toBe(
      `lnurlw://api.example.com/api/cards/card-1/scan?p=${body.p}&c=${body.c}`
    )
    // Keys never appear in the response.
    expect(body.k0).toBeUndefined()
    expect(body.k1).toBeUndefined()
  })

  // A signed tap spends from the holder's wallet and proves possession for a
  // RECOVER QR, so CARDS_WRITE alone must not sign for somebody else's card.
  describe('paired card', () => {
    const paired = (userId: string) =>
      vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
        userId,
        ntag424: createNtag424Fixture({ ctr: 7 })
      } as any)

    it('403s an OPERATOR on another user’s card', async () => {
      mockCaller(Role.OPERATOR)
      paired('victim-1')

      const res = await emulate()
      const body: any = await assertResponse(res, 403)

      expect(body.p).toBeUndefined()
      expect(body.c).toBeUndefined()
    })

    it('403s a device token, even an ADMIN’s and even on its owner’s card', async () => {
      mockCaller(Role.ADMIN, true)
      paired('victim-1')
      expect((await emulate()).status).toBe(403)

      paired(CALLER_ID)
      expect((await emulate()).status).toBe(403)
    })

    it('signs for the card’s own owner', async () => {
      mockCaller(Role.OPERATOR)
      paired(CALLER_ID)

      const body: any = await assertResponse(await emulate(), 200)
      expect(body.ctr).toBe(8)
    })

    it('signs for an ADMIN session', async () => {
      mockCaller(Role.ADMIN)
      paired('victim-1')

      const body: any = await assertResponse(await emulate(), 200)
      expect(body.ctr).toBe(8)
    })
  })

  it('403s an OPERATOR on an unowned card bound to another user’s wallet', async () => {
    // A tap on it would spend from that wallet.
    mockCaller(Role.OPERATOR)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      userId: null,
      remoteWallet: { userId: 'victim-1' },
      ntag424: createNtag424Fixture({ ctr: 7 })
    } as any)

    expect((await emulate()).status).toBe(403)
  })

  it('403s the holder of a card still bound to another user’s wallet', async () => {
    // Reachable by activating an admin-bound card with its OTC.
    mockCaller(Role.OPERATOR)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      userId: CALLER_ID,
      remoteWallet: { userId: 'victim-1' },
      ntag424: createNtag424Fixture({ ctr: 7 })
    } as any)

    expect((await emulate()).status).toBe(403)
  })

  // The tap would outlive the claim: signed today, it still spends from
  // whoever activates the card tomorrow.
  it.each([
    ['an OPERATOR', false],
    ['a device token', true]
  ])('403s %s on a card nobody owns yet', async (_who, deviceToken) => {
    mockCaller(Role.OPERATOR, deviceToken)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      userId: null,
      remoteWallet: null,
      ntag424: createNtag424Fixture({ ctr: 7 })
    } as any)

    expect((await emulate()).status).toBe(403)
  })

  it('returns 404 for a missing card', async () => {
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/cards/none/emulate-tap', {
      method: 'POST',
      body: {}
    })
    const res = await POST(req, createParamsPromise({ id: 'none' }))

    expect(res.status).toBe(404)
  })

  it('returns 400 when the card has no NTAG424', async () => {
    mockCaller(Role.ADMIN)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      ntag424: null
    } as any)

    const req = createNextRequest('/api/cards/card-1/emulate-tap', {
      method: 'POST',
      body: {}
    })
    const res = await POST(req, createParamsPromise({ id: 'card-1' }))

    expect(res.status).toBe(400)
  })
})
