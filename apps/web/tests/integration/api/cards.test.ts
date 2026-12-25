import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createCardFixture,
  createCardDesignFixture,
  createNtag424Fixture
} from '@/tests/helpers/fixtures'
import { AuthorizationError } from '@/types/server/errors'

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

vi.mock('@/lib/auth/unified-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth/unified-auth')>()),
  authenticateWithPermission: vi.fn()
}))

vi.mock('@/lib/ntag424', () => ({
  generateNtag424Values: vi.fn(() => ({
    cid: 'AABBCCDDEE1122',
    k0: '0'.repeat(32),
    k1: '1'.repeat(32),
    k2: '2'.repeat(32),
    k3: '3'.repeat(32),
    k4: '4'.repeat(32),
    ctr: 0
  }))
}))

import { GET, POST } from '@/app/api/cards/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'

const ADMIN_PUBKEY = 'a'.repeat(64)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

function mockAdminAuth() {
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: ADMIN_PUBKEY,
    role: 'ADMIN' as any,
    method: 'nip98'
  })
}

function mockAdminAuthReject() {
  vi.mocked(authenticateWithPermission).mockRejectedValue(
    new AuthorizationError('Not authorized')
  )
}

describe('GET /api/cards', () => {
  it('returns all cards for admin', async () => {
    mockAdminAuth()
    const design = createCardDesignFixture()
    const ntag424 = createNtag424Fixture()
    const card = {
      ...createCardFixture(),
      design,
      ntag424,
      user: { pubkey: ADMIN_PUBKEY }
    }
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([card] as any)

    const req = createNextRequest('/api/cards')
    const res = await GET(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toHaveLength(1)
    expect(body[0].id).toBe(card.id)

    // The list must never select the NTAG424 keys — only the public UID/counter.
    const arg: any = vi.mocked(prismaMock.card.findMany).mock.calls[0][0]
    expect(arg.select.ntag424.select.cid).toBe(true)
    expect(arg.select.ntag424.select.ctr).toBe(true)
    expect(arg.select.ntag424.select.k0).toBeUndefined()
    expect(arg.select.ntag424.select.k1).toBeUndefined()
  })

  it('filters by paired=true (cards with an owner)', async () => {
    mockAdminAuth()
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([])

    const req = createNextRequest('/api/cards', {
      searchParams: { paired: 'true' }
    })
    const res = await GET(req)
    await assertResponse(res, 200)

    // Paired === has an owner (`userId`), not `otc` (which every card has).
    expect(prismaMock.card.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: { not: null } })
      })
    )
  })

  it('filters by used=false', async () => {
    mockAdminAuth()
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([])

    const req = createNextRequest('/api/cards', {
      searchParams: { used: 'false' }
    })
    const res = await GET(req)
    await assertResponse(res, 200)

    expect(prismaMock.card.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ lastUsedAt: { equals: null } })
      })
    )
  })

  it('returns empty array when no cards', async () => {
    mockAdminAuth()
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([])

    const req = createNextRequest('/api/cards')
    const res = await GET(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual([])
  })

  it('rejects non-admin', async () => {
    mockAdminAuthReject()

    const req = createNextRequest('/api/cards')
    const res = await GET(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('POST /api/cards', () => {
  it('creates a new card with NTAG424 values', async () => {
    mockAdminAuth()
    const ntag = createNtag424Fixture({ cid: 'AABBCCDDEE1122' })
    vi.mocked(prismaMock.ntag424.create).mockResolvedValue(ntag as any)

    const createdCard = {
      id: 'card-id',
      createdAt: new Date(),
      title: 'New Card',
      lastUsedAt: null,
      username: null,
      otc: 'random-otc',
      kind: 'SIMPLE',
      design: createCardDesignFixture(),
      ntag424: ntag,
      user: null
    }
    vi.mocked(prismaMock.card.create).mockResolvedValue(createdCard as any)

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AA:BB:CC:DD:EE:11:22', designId: 'design-1' }
    })
    const res = await POST(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toMatchObject({ title: 'New Card' })
    expect(prismaMock.ntag424.create).toHaveBeenCalled()
    expect(prismaMock.card.create).toHaveBeenCalled()
  })

  it('persists the card kind when provided', async () => {
    mockAdminAuth()
    const ntag = createNtag424Fixture({ cid: 'AABBCCDDEE1122' })
    vi.mocked(prismaMock.ntag424.create).mockResolvedValue(ntag as any)
    vi.mocked(prismaMock.card.create).mockResolvedValue({
      id: 'card-id',
      createdAt: new Date(),
      title: 'New Card',
      lastUsedAt: null,
      username: null,
      otc: 'otc',
      kind: 'MASTER',
      design: createCardDesignFixture(),
      ntag424: ntag,
      user: null
    } as any)

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AA:BB:CC:DD:EE:11:22', designId: 'design-1', kind: 'MASTER' }
    })
    const res = await POST(req)
    const body: any = await assertResponse(res, 200)

    expect(body.kind).toBe('MASTER')
    expect(prismaMock.card.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: 'MASTER' })
      })
    )
  })

  it('rejects missing designId', async () => {
    mockAdminAuth()

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AABBCCDDEE1122' }
    })
    const res = await POST(req)

    expect(res.status).toBe(400)
  })

  it('rejects non-admin', async () => {
    mockAdminAuthReject()

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AABBCC', designId: 'd1' }
    })
    const res = await POST(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })

  it('rejects missing card id', async () => {
    mockAdminAuth()

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { designId: 'design-1' }
    })
    const res = await POST(req)

    expect(res.status).toBe(400)
  })

  it('returns 409 (not 500) when a card with the same UID already exists', async () => {
    mockAdminAuth()
    // The UID is the NTAG424 primary key — a re-used one is a conflict.
    vi.mocked(prismaMock.ntag424.findUnique).mockResolvedValue({
      cid: 'AABBCCDDEE1122'
    } as any)

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AA:BB:CC:DD:EE:11:22', designId: 'design-1' }
    })
    const res = await POST(req)
    const body: any = await assertResponse(res, 409)

    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.message).toMatch(/already exists/i)
    expect(prismaMock.ntag424.create).not.toHaveBeenCalled()
  })

  it('maps a P2002 unique-constraint race to a 409, not a 500', async () => {
    mockAdminAuth()
    vi.mocked(prismaMock.ntag424.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.ntag424.create).mockRejectedValue({ code: 'P2002' })

    const req = createNextRequest('/api/cards', {
      method: 'POST',
      body: { id: 'AABBCCDDEE1122', designId: 'design-1' }
    })
    const res = await POST(req)
    const body: any = await assertResponse(res, 409)

    expect(body.error.code).toBe('CONFLICT')
  })
})
