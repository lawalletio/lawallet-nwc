import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createCardFixture,
  createCardDesignFixture,
  createNtag424Fixture
} from '@/tests/helpers/fixtures'
import { AuthorizationError } from '@/types/server/errors'
import { getOpenApiDocument } from '@lawallet-nwc/openapi'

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

// The role and scope rules stay real; only who is calling is stubbed.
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
import { Permission, Role } from '@/lib/auth/permissions'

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

describe('GET /api/cards paging', () => {
  const createdAt = new Date('2026-01-02T03:04:05.000Z')
  const cursorFor = (list: string, id: string) =>
    Buffer.from(JSON.stringify([list, createdAt, id])).toString('base64url')

  function row(id: string, userId: string | null = null) {
    return {
      id,
      createdAt,
      title: null,
      lastUsedAt: null,
      username: null,
      otc: null,
      remoteWalletId: null,
      kind: 'SIMPLE',
      userId,
      blockedAt: null,
      disabledAt: null,
      design: createCardDesignFixture(),
      ntag424: null,
      user: userId ? { pubkey: `pk-${userId}`, lightningAddresses: [] } : null
    }
  }

  const listArgs = () =>
    vi.mocked(prismaMock.card.findMany).mock.calls[0][0] as any
  const masterArgs = () =>
    vi.mocked(prismaMock.card.findMany).mock.calls[1][0] as any

  beforeEach(mockAdminAuth)

  it('answers the whole list, unbounded, when no limit is sent', async () => {
    vi.mocked(prismaMock.card.findMany)
      .mockResolvedValueOnce([row('c1', 'u1'), row('c2')] as any)
      .mockResolvedValueOnce([{ id: 'm1', userId: 'u1' }] as any)

    const body = (await assertResponse(
      await GET(createNextRequest('/api/cards')),
      200
    )) as { id: string; masterCardId: string | null }[]

    expect(listArgs().take).toBeUndefined()
    expect(listArgs().cursor).toBeUndefined()
    expect(listArgs().where).toEqual({})
    // Every master, read alongside the list.
    expect(masterArgs().where).toEqual({
      kind: 'MASTER',
      userId: { not: null }
    })
    expect(body.map(c => [c.id, c.masterCardId])).toEqual([
      ['c1', 'm1'],
      ['c2', null]
    ])
  })

  it('answers one page and the cursor of the next when a limit is sent', async () => {
    // One row more than asked for: the proof that another page exists.
    vi.mocked(prismaMock.card.findMany)
      .mockResolvedValueOnce([
        row('c1', 'u1'),
        row('c2', 'u1'),
        row('c3', 'u3')
      ] as any)
      .mockResolvedValueOnce([{ id: 'c2', userId: 'u1' }] as any)

    const body = (await assertResponse(
      await GET(createNextRequest('/api/cards?limit=2')),
      200
    )) as {
      items: { id: string; masterCardId: string | null }[]
      nextCursor: string | null
    }

    expect(listArgs().take).toBe(3)
    expect(listArgs().cursor).toBeUndefined()
    expect(listArgs().orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    expect(body.items.map(c => [c.id, c.masterCardId])).toEqual([
      ['c1', 'c2'],
      ['c2', 'c2']
    ])
    // Opaque: the last row's whole sort key, tagged with the list it is for.
    expect(body.nextCursor).toBe(cursorFor('cards', 'c2'))
    // Masters only for the holders on the page: u3 belongs to the look-ahead
    // row, which is not part of it.
    expect(masterArgs().where).toEqual({
      kind: 'MASTER',
      userId: { in: ['u1'] }
    })
  })

  it('reads no masters for a page without holders', async () => {
    vi.mocked(prismaMock.card.findMany).mockResolvedValueOnce([
      row('c1'),
      row('c2')
    ] as any)

    const body = await assertResponse(
      await GET(createNextRequest('/api/cards?limit=2')),
      200
    )

    expect(prismaMock.card.findMany).toHaveBeenCalledTimes(1)
    expect(body).toMatchObject({
      items: [{ id: 'c1' }, { id: 'c2' }],
      nextCursor: null
    })
  })

  it('continues after the cursor and ends with a null cursor', async () => {
    vi.mocked(prismaMock.card.findMany).mockResolvedValueOnce([
      row('c3')
    ] as any)

    const body = await assertResponse(
      await GET(
        createNextRequest(
          `/api/cards?limit=2&designId=d1&cursor=${cursorFor('cards', 'c2')}`
        )
      ),
      200
    )

    // "Sorts after c2", next to the list's own filter: no row is re-read.
    expect(listArgs().cursor).toBeUndefined()
    expect(listArgs().skip).toBeUndefined()
    expect(listArgs().where).toEqual({
      AND: [
        { designId: 'd1' },
        {
          AND: [
            { createdAt: { lte: createdAt } },
            {
              OR: [
                { AND: [{ createdAt: { lt: createdAt } }] },
                { AND: [{ createdAt }, { id: { lt: 'c2' } }] }
              ]
            }
          ]
        }
      ]
    })
    expect(body).toMatchObject({ items: [{ id: 'c3' }], nextCursor: null })
  })

  it.each([
    ['a cursor without a limit', `cursor=${cursorFor('cards', 'c2')}`],
    ['a cursor of another list', `limit=2&cursor=${cursorFor('users', 'c2')}`],
    ['a cursor that does not decode', 'limit=2&cursor=c2'],
    ['a NUL byte in q', 'limit=2&q=a%00b']
  ])('rejects %s', async (_, qs) => {
    await assertResponse(await GET(createNextRequest(`/api/cards?${qs}`)), 400)
    expect(prismaMock.card.findMany).not.toHaveBeenCalled()
  })

  it('matches q literally: LIKE wildcards are escaped', async () => {
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await GET(createNextRequest('/api/cards?q=a_b%25')),
      200
    )

    expect(listArgs().where.OR[0]).toEqual({
      id: { contains: 'a\\_b\\%', mode: 'insensitive' }
    })
  })

  it('searches id, owner pubkey and primary address, and filters by design, on the server', async () => {
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await GET(
        createNextRequest(
          '/api/cards?limit=10&q=%20Ali%20&designId=d1&paired=true'
        )
      ),
      200
    )

    expect(listArgs().where).toEqual({
      userId: { not: null },
      designId: 'd1',
      OR: [
        { id: { contains: 'Ali', mode: 'insensitive' } },
        { user: { pubkey: { contains: 'Ali', mode: 'insensitive' } } },
        {
          user: {
            lightningAddresses: {
              some: {
                isPrimary: true,
                username: { contains: 'Ali', mode: 'insensitive' }
              }
            }
          }
        }
      ]
    })
  })

  it('returns rows that are what the OpenAPI document says', async () => {
    const full = {
      ...row('c1', 'u1'),
      title: 'Front desk',
      lastUsedAt: createdAt,
      otc: 'otc-1',
      remoteWalletId: 'w1',
      ntag424: { cid: 'AABBCCDDEE1122', ctr: 3, createdAt },
      user: { pubkey: 'pk-u1', lightningAddresses: [{ username: 'alice' }] }
    }
    vi.mocked(prismaMock.card.findMany)
      .mockResolvedValueOnce([full, row('c2')] as any)
      .mockResolvedValueOnce([] as any)

    const [everything, bare] = (await assertResponse(
      await GET(createNextRequest('/api/cards')),
      200
    )) as Record<string, unknown>[]

    const documented = (getOpenApiDocument().paths as any)['/api/cards'].get
      .responses[200].content['application/json'].schema.anyOf[0].items
    // Every field a card can carry is documented; a card with none of the
    // optional ones still has all the required ones.
    expect(Object.keys(documented.properties).sort()).toEqual(
      Object.keys(everything).sort()
    )
    expect([...documented.required].sort()).toEqual(Object.keys(bare).sort())
  })

  it.each([
    ['ADMIN', { role: Role.ADMIN }, true],
    ['OPERATOR', { role: Role.OPERATOR }, true],
    ['VIEWER', { role: Role.VIEWER }, false],
    [
      'a device token that only reads cards',
      { role: Role.ADMIN, scopes: [Permission.CARDS_READ], deviceToken: true },
      false
    ],
    [
      'a device token that writes cards',
      {
        role: Role.USER,
        scopes: [Permission.CARDS_READ, Permission.CARDS_WRITE],
        deviceToken: true
      },
      true
    ]
  ])('%s sees the pairing code: %s', async (_, caller, sees) => {
    vi.mocked(authenticateWithPermission).mockResolvedValue({
      pubkey: 'caller',
      method: 'jwt',
      ...caller
    })
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([
      { ...row('c1'), otc: 'otc-1' }
    ] as any)
    const expected = sees ? 'otc-1' : undefined

    const all: any = await assertResponse(
      await GET(createNextRequest('/api/cards')),
      200
    )
    expect(all[0].otc).toBe(expected)
    const page: any = await assertResponse(
      await GET(createNextRequest('/api/cards?limit=10')),
      200
    )
    expect(page.items[0].otc).toBe(expected)
  })

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    await assertResponse(
      await GET(createNextRequest(`/api/cards?limit=${limit}`)),
      400
    )
    expect(prismaMock.card.findMany).not.toHaveBeenCalled()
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
