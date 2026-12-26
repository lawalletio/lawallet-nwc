import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'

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
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { auth: {}, cardScan: {}, sensitive: {}, default: {} }
}))

vi.mock('@/lib/auth/unified-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth/unified-auth')>()),
  authenticateWithPermission: vi.fn()
}))

vi.mock('@/lib/public-url', () => ({
  // Activation URLs use the instance API endpoint, not the LUD-16 domain.
  resolveApiUrl: vi.fn(async () => 'https://test.example')
}))

import {
  POST as MintToken,
  GET as ListTokens
} from '@/app/api/cards/[id]/activation-tokens/route'
import { POST as RescueCard } from '@/app/api/cards/[id]/rescue/route'
import {
  authenticateWithPermission,
  authHasPermission,
  type AuthResult
} from '@/lib/auth/unified-auth'
import { Permission, Role } from '@/lib/auth/permissions'
import { logActivity } from '@/lib/activity-log'

const ADMIN_PUBKEY = 'a'.repeat(64)
const logged = vi.spyOn(logActivity, 'fireAndForget')

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

function mockAuth() {
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: ADMIN_PUBKEY,
    role: 'OPERATOR' as any,
    method: 'jwt'
  })
}

/** Lets the caller through only if it really holds the route's permission. */
function mockCaller(caller: Pick<AuthResult, 'role' | 'scopes'>) {
  const auth: AuthResult = {
    pubkey: ADMIN_PUBKEY,
    method: 'jwt',
    deviceToken: !!caller.scopes,
    ...caller
  }
  vi.mocked(authenticateWithPermission).mockImplementation(
    async (_request, permission) => {
      if (!authHasPermission(auth, permission)) {
        throw new AuthorizationError('Not authorized')
      }
      return auth
    }
  )
}

/** Metadata of every activity entry the request wrote. */
function loggedMetadata() {
  return logged.mock.calls.map(([entry]) => entry.metadata)
}

function mockAuthReject() {
  vi.mocked(authenticateWithPermission).mockRejectedValue(
    new AuthorizationError('Not authorized')
  )
}

describe('POST /api/cards/[id]/activation-tokens', () => {
  it('mints a ONE_TIME token with a QR payload built from the public URL', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1',
      kind: 'SIMPLE',
      blockedAt: null
    } as any)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null as any)
    vi.mocked(prismaMock.cardActivationToken.updateMany).mockResolvedValue({
      count: 0
    } as any)
    vi.mocked(prismaMock.cardActivationToken.create).mockImplementation(
      (async (args: any) => args.data) as any
    )

    const req = createNextRequest('/api/cards/card1/activation-tokens', {
      method: 'POST',
      body: { qrKind: 'ONE_TIME' }
    })
    const res = await MintToken(req, createParamsPromise({ id: 'card1' }))
    const body: any = await assertResponse(res, 201)

    expect(body.qrKind).toBe('ONE_TIME')
    expect(body.qrPayload).toMatch(
      /^https:\/\/test\.example\/wallet\/activate\/[0-9a-f]{32}$/
    )
    // Replaces any prior active ONE_TIME token before inserting.
    expect(prismaMock.cardActivationToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { cardId: 'card1', qrKind: 'ONE_TIME', status: 'PENDING' },
        data: { status: 'REVOKED' }
      })
    )
    expect(prismaMock.cardActivationToken.create).toHaveBeenCalled()
    expect(loggedMetadata()).toEqual([{ cardId: 'card1', qrKind: 'ONE_TIME' }])
  })

  it('rejects FOREVER QRs as not yet supported (400)', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1',
      kind: 'MASTER',
      blockedAt: null
    } as any)

    const req = createNextRequest('/api/cards/card1/activation-tokens', {
      method: 'POST',
      body: { qrKind: 'FOREVER' }
    })
    const res = await MintToken(req, createParamsPromise({ id: 'card1' }))

    expect(res.status).toBe(400)
    expect(prismaMock.cardActivationToken.create).not.toHaveBeenCalled()
  })

  it('returns 404 when the card does not exist', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null as any)

    const req = createNextRequest('/api/cards/missing/activation-tokens', {
      method: 'POST',
      body: { qrKind: 'ONE_TIME' }
    })
    const res = await MintToken(req, createParamsPromise({ id: 'missing' }))

    expect(res.status).toBe(404)
  })

  it('rejects callers without CARDS_WRITE', async () => {
    mockAuthReject()

    const req = createNextRequest('/api/cards/card1/activation-tokens', {
      method: 'POST',
      body: { qrKind: 'ONE_TIME' }
    })
    const res = await MintToken(req, createParamsPromise({ id: 'card1' }))

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/cards/[id]/activation-tokens', () => {
  it('lists only active (non-expired) PENDING tokens', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1'
    } as any)
    vi.mocked(prismaMock.cardActivationToken.findMany).mockResolvedValue([
      {
        id: 'live',
        qrKind: 'ONE_TIME',
        purpose: 'RECOVER',
        // Minted by a request that named another host.
        qrPayload: 'https://attacker.example/wallet/activate/live',
        status: 'PENDING',
        expiresAt: null,
        createdAt: new Date()
      },
      {
        id: 'stale',
        qrKind: 'ONE_TIME',
        purpose: 'ACTIVATE',
        qrPayload: 'https://test.example/wallet/activate/stale',
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 1000),
        createdAt: new Date()
      }
    ] as any)

    const req = createNextRequest('/api/cards/card1/activation-tokens')
    const res = await ListTokens(req, createParamsPromise({ id: 'card1' }))
    const body: any = await assertResponse(res, 200)

    expect(body).toHaveLength(1)
    expect(body[0].tokenId).toBe('live')
    // Built for whoever reads it, never the URL the mint left in the row.
    expect(new URL(body[0].qrPayload).host).not.toBe('attacker.example')
    expect(body[0].qrPayload).toMatch(/\/wallet\/activate\/live\?tag=recover$/)
    expect(body[0]).not.toHaveProperty('purpose')
  })

  it('answers 401 without credentials', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await ListTokens(
      createNextRequest('/api/cards/card1/activation-tokens'),
      createParamsPromise({ id: 'card1' })
    )

    expect(res.status).toBe(401)
    expect(prismaMock.cardActivationToken.findMany).not.toHaveBeenCalled()
  })

  it('asks only for activation tokens', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1'
    } as any)
    vi.mocked(prismaMock.cardActivationToken.findMany).mockResolvedValue([])

    await ListTokens(
      createNextRequest('/api/cards/card1/activation-tokens'),
      createParamsPromise({ id: 'card1' })
    )

    expect(prismaMock.cardActivationToken.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { cardId: 'card1', status: 'PENDING', purpose: 'ACTIVATE' }
      })
    )
  })

  it.each([
    ['ADMIN', { role: Role.ADMIN }, 200],
    ['OPERATOR', { role: Role.OPERATOR }, 200],
    ['VIEWER', { role: Role.VIEWER }, 403],
    ['USER', { role: Role.USER }, 403],
    [
      'a device token with cards:write',
      { role: Role.USER, scopes: [Permission.CARDS_WRITE] },
      200
    ],
    [
      'an admin device token with only cards:read',
      { role: Role.ADMIN, scopes: [Permission.CARDS_READ] },
      403
    ]
  ])('answers %s with the right status', async (_name, caller, status) => {
    mockCaller(caller)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1'
    } as any)
    vi.mocked(prismaMock.cardActivationToken.findMany).mockResolvedValue([])

    const res = await ListTokens(
      createNextRequest('/api/cards/card1/activation-tokens'),
      createParamsPromise({ id: 'card1' })
    )

    expect(res.status).toBe(status)
    expect(prismaMock.cardActivationToken.findMany).toHaveBeenCalledTimes(
      status === 200 ? 1 : 0
    )
  })
})

describe('POST /api/cards/[id]/rescue', () => {
  it('revokes outstanding tokens, unassigns the card, and mints a fresh ONE_TIME token', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1',
      blockedAt: null
    } as any)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null as any)
    vi.mocked(prismaMock.cardActivationToken.updateMany).mockResolvedValue({
      count: 2
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue({ id: 'card1' } as any)
    vi.mocked(prismaMock.cardActivationToken.create).mockImplementation(
      (async (args: any) => args.data) as any
    )

    const req = createNextRequest('/api/cards/card1/rescue', { method: 'POST' })
    const res = await RescueCard(req, createParamsPromise({ id: 'card1' }))
    const body: any = await assertResponse(res, 201)

    expect(body.qrKind).toBe('ONE_TIME')
    expect(body.qrPayload).toMatch(
      /^https:\/\/test\.example\/wallet\/activate\/[0-9a-f]{32}$/
    )
    // Card unassigned: holder, lightning address, bound wallet, and the MASTER
    // designation all cleared — the latter belongs to the account it just left.
    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'card1' },
        data: {
          userId: null,
          username: null,
          remoteWalletId: null,
          kind: 'SIMPLE'
        }
      })
    )
    expect(loggedMetadata()).toEqual([{ cardId: 'card1' }])
  })

  it('returns 404 when the card does not exist', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null as any)

    const req = createNextRequest('/api/cards/missing/rescue', {
      method: 'POST'
    })
    const res = await RescueCard(req, createParamsPromise({ id: 'missing' }))

    expect(res.status).toBe(404)
  })

  it('refuses to rescue a blocked card (409) and mints nothing', async () => {
    mockAuth()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card1',
      blockedAt: new Date()
    } as any)

    const req = createNextRequest('/api/cards/card1/rescue', { method: 'POST' })
    const res = await RescueCard(req, createParamsPromise({ id: 'card1' }))

    expect(res.status).toBe(409)
    expect(prismaMock.cardActivationToken.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })
})
