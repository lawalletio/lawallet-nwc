import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createCardDesignFixture } from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { Role } from '@/lib/auth/permissions'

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

// `/list`, `/count` and `/import` use the unified permission helper so that
// JWT-authenticated admin clients (the dashboard) can hit them. `/get/[id]`
// still runs through the legacy NIP-98 wrapper.
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

vi.mock('@/lib/admin-auth', () => ({
  validateRoleAuth: vi.fn()
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn()
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: new Proxy(
    {},
    { get: (_t, key) => `card.${String(key).toLowerCase()}` }
  ),
  logActivity: Object.assign(vi.fn(), { fireAndForget: vi.fn() })
}))

import { GET as ListGet } from '@/app/api/card-designs/list/route'
import { GET as CountGet } from '@/app/api/card-designs/count/route'
import { GET as GetById } from '@/app/api/card-designs/get/[id]/route'
import { POST as CreatePost } from '@/app/api/card-designs/route'
import { PUT as UpdatePut } from '@/app/api/card-designs/[id]/route'
import { POST as ImportPost } from '@/app/api/card-designs/import/route'
import {
  POST as ImportVeintiunoPost,
  DELETE as RemoveVeintiunoDelete
} from '@/app/api/card-designs/import-veintiuno/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { validateRoleAuth } from '@/lib/admin-auth'
import { getSettings } from '@/lib/settings'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { logActivity } from '@/lib/activity-log'

const mockAdmin = () =>
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: 'admin',
    role: Role.ADMIN,
    method: 'jwt'
  })

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/card-designs/list', () => {
  it('returns all card designs for admin', async () => {
    mockAdmin()
    const design = createCardDesignFixture()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([design] as any)

    const req = createNextRequest('/api/card-designs/list')
    const res = await ListGet(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toHaveLength(1)
    expect(body[0].id).toBe(design.id)
  })

  it('returns empty array when no designs', async () => {
    mockAdmin()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])

    const req = createNextRequest('/api/card-designs/list')
    const res = await ListGet(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual([])
  })

  it('rejects callers without CARD_DESIGNS_READ', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/card-designs/list')
    const res = await ListGet(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/card-designs/count', () => {
  it('returns count for admin', async () => {
    mockAdmin()
    vi.mocked(prismaMock.cardDesign.count).mockResolvedValue(42)

    const req = createNextRequest('/api/card-designs/count')
    const res = await CountGet(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ count: 42 })
  })

  it('rejects callers without CARD_DESIGNS_READ', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/card-designs/count')
    const res = await CountGet(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/card-designs/get/[id]', () => {
  it('returns design by ID for admin', async () => {
    vi.mocked(validateRoleAuth).mockResolvedValue('admin')
    const design = createCardDesignFixture()
    vi.mocked(prismaMock.cardDesign.findUnique).mockResolvedValue(design as any)

    const req = createNextRequest(`/api/card-designs/get/${design.id}`)
    const res = await GetById(req, createParamsPromise({ id: design.id }))
    const body: any = await assertResponse(res, 200)

    expect(body.id).toBe(design.id)
  })

  it('returns 404 for nonexistent design', async () => {
    vi.mocked(validateRoleAuth).mockResolvedValue('admin')
    vi.mocked(prismaMock.cardDesign.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/card-designs/get/nonexistent')
    const res = await GetById(req, createParamsPromise({ id: 'nonexistent' }))

    expect(res.status).toBe(404)
  })

  it('rejects non-admin', async () => {
    vi.mocked(validateRoleAuth).mockRejectedValue(new Error('unauthorized'))

    const req = createNextRequest('/api/card-designs/get/some-id')
    const res = await GetById(req, createParamsPromise({ id: 'some-id' }))

    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(validateRoleAuth).toHaveBeenCalledWith(expect.anything(), Role.ADMIN)
  })
})

// Zod 3's `.url()` is a bare `new URL()` check that accepts every scheme, so
// these assert the scheme allowlist is actually wired into the routes — not
// just present on the schema.
const UNSAFE_URLS = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:image/svg+xml,<svg onload="alert(1)"/>',
  'file:///etc/passwd'
]

describe('POST /api/card-designs', () => {
  it('creates a design from an https image URL', async () => {
    mockAdmin()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)
    vi.mocked(prismaMock.cardDesign.create).mockResolvedValue({
      id: 'd1',
      imageUrl: 'https://blossom.example.com/a.png',
      description: 'Blue',
      createdAt: new Date(),
      archivedAt: null
    } as any)

    const req = createNextRequest('/api/card-designs', {
      method: 'POST',
      body: {
        description: 'Blue',
        imageUrl: 'https://blossom.example.com/a.png'
      }
    })
    const body: any = await assertResponse(await CreatePost(req), 200)

    expect(body.imageUrl).toBe('https://blossom.example.com/a.png')
  })

  it.each(UNSAFE_URLS)('rejects imageUrl %s with 400', async url => {
    mockAdmin()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)

    const req = createNextRequest('/api/card-designs', {
      method: 'POST',
      body: { description: 'Blue', imageUrl: url }
    })
    const res = await CreatePost(req)

    expect(res.status).toBe(400)
    expect(prismaMock.cardDesign.create).not.toHaveBeenCalled()
  })
})

describe('PUT /api/card-designs/[id]', () => {
  it.each(UNSAFE_URLS)('rejects imageUrl %s with 400', async url => {
    mockAdmin()

    const req = createNextRequest('/api/card-designs/d1', {
      method: 'PUT',
      body: { imageUrl: url }
    })
    const res = await UpdatePut(req, createParamsPromise({ id: 'd1' }))

    expect(res.status).toBe(400)
    expect(prismaMock.cardDesign.update).not.toHaveBeenCalled()
  })
})

describe('PUT /api/card-designs/[id] — audit attribution', () => {
  it('attributes the update to the acting admin in the audit log', async () => {
    mockAdmin()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'admin-user-1'
    } as any)
    vi.mocked(prismaMock.cardDesign.findUnique).mockResolvedValue({
      id: 'd1'
    } as any)
    vi.mocked(prismaMock.cardDesign.update).mockResolvedValue({
      id: 'd1',
      imageUrl: 'https://blossom.example.com/a.png',
      description: 'Renamed',
      createdAt: new Date(),
      archivedAt: null
    } as any)

    const req = createNextRequest('/api/card-designs/d1', {
      method: 'PUT',
      body: { description: 'Renamed' }
    })
    await assertResponse(
      await UpdatePut(req, createParamsPromise({ id: 'd1' })),
      200
    )

    // Guards against a "fake fix" that hardcodes a userId without actually
    // resolving the caller: the audit row must carry the id returned by
    // resolveAccountByPubkey(auth.pubkey), not an arbitrary string.
    expect(resolveAccountByPubkey).toHaveBeenCalledWith('admin')
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'CARD',
        event: 'card.card_design_updated',
        message: 'Card design updated: Renamed',
        userId: 'admin-user-1',
        metadata: expect.objectContaining({
          designId: 'd1',
          archived: false,
          changedBy: 'admin'
        })
      })
    )
  })

  it('records the actor pubkey in metadata even when account resolution fails', async () => {
    mockAdmin()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(prismaMock.cardDesign.findUnique).mockResolvedValue({
      id: 'd1'
    } as any)
    vi.mocked(prismaMock.cardDesign.update).mockResolvedValue({
      id: 'd1',
      imageUrl: 'https://blossom.example.com/a.png',
      description: 'Renamed',
      createdAt: new Date(),
      archivedAt: null
    } as any)

    const req = createNextRequest('/api/card-designs/d1', {
      method: 'PUT',
      body: { description: 'Renamed' }
    })
    await assertResponse(
      await UpdatePut(req, createParamsPromise({ id: 'd1' })),
      200
    )

    // `changedBy` is the resilience fallback: when the pubkey isn't linked to
    // a User row the audit row must still record the actor somewhere.
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: null,
        metadata: expect.objectContaining({
          changedBy: 'admin'
        })
      })
    )
  })

  it('returns 404 and writes no audit row when the design does not exist', async () => {
    mockAdmin()
    vi.mocked(prismaMock.cardDesign.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/card-designs/missing', {
      method: 'PUT',
      body: { description: 'Renamed' }
    })
    const res = await UpdatePut(req, createParamsPromise({ id: 'missing' }))

    expect(res.status).toBe(404)
    // Actor resolution runs only after the existence check, so a 404 neither
    // wastes the lookup nor logs a spurious CARD_DESIGN_UPDATED row.
    expect(resolveAccountByPubkey).not.toHaveBeenCalled()
    expect(prismaMock.cardDesign.update).not.toHaveBeenCalled()
    expect(logActivity.fireAndForget).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'card.card_design_updated' })
    )
  })
})

describe('POST /api/card-designs/import', () => {
  it('imports new designs from veintiuno.lat', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'comm-1'
    })

    // Mock global fetch for veintiuno.lat
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'new-1',
            communityId: 'comm-1',
            imageUrl: 'https://img.com/1.png',
            description: 'Design 1'
          },
          {
            id: 'new-2',
            communityId: 'comm-1',
            imageUrl: 'https://img.com/2.png',
            description: 'Design 2'
          },
          {
            id: 'other-comm',
            communityId: 'comm-other',
            imageUrl: 'https://img.com/3.png',
            description: 'Other'
          }
        ]),
        { status: 200 }
      )
    )

    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([]) // no existing
    vi.mocked(prismaMock.cardDesign.create).mockImplementation((async ({
      data
    }: any) => ({
      id: data.id,
      imageUrl: data.imageUrl,
      description: data.description,
      createdAt: new Date()
    })) as any)

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const res = await ImportPost(req)
    const body: any = await assertResponse(res, 200)

    expect(body.success).toBe(true)
    expect(body.imported).toBe(2)
    expect(body.designs).toHaveLength(2)
    // A catalog that never answers must not hold the request open.
    expect(vi.mocked(globalThis.fetch).mock.calls[0][1]?.signal).toBeInstanceOf(
      AbortSignal
    )
  })

  it('skips already existing designs', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'comm-1'
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'existing-1',
            communityId: 'comm-1',
            imageUrl: 'https://img.com/1.png',
            description: 'd'
          }
        ]),
        { status: 200 }
      )
    )

    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([
      { id: 'existing-1' },
      { id: 'existing-2' }
    ] as any)

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const res = await ImportPost(req)
    const body: any = await assertResponse(res, 200)

    expect(body.imported).toBe(0)
    // `skipped` reports the count of fetched designs that were already in the
    // DB, not the size of an unrelated local mock array.
    expect(body.skipped).toBe(1)
    expect(prismaMock.cardDesign.create).not.toHaveBeenCalled()
  })

  it('drops catalog entries whose imageUrl is not http(s)', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'comm-1'
    })

    // A compromised or changed upstream catalog must not be able to seed a
    // non-http scheme into a column the admin UI renders.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'good',
            communityId: 'comm-1',
            imageUrl: 'https://img.com/1.png',
            description: 'Good'
          },
          {
            id: 'xss',
            communityId: 'comm-1',
            imageUrl: 'javascript:alert(1)',
            description: 'Bad'
          },
          {
            id: 'inline',
            communityId: 'comm-1',
            imageUrl: 'data:image/svg+xml,<svg onload="alert(1)"/>',
            description: 'Bad'
          },
          {
            id: 'local',
            communityId: 'comm-1',
            imageUrl: 'file:///etc/passwd',
            description: 'Bad'
          }
        ]),
        { status: 200 }
      )
    )

    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.cardDesign.create).mockImplementation((async ({
      data
    }: any) => ({
      ...data,
      createdAt: new Date()
    })) as any)

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const body: any = await assertResponse(await ImportPost(req), 200)

    expect(body.imported).toBe(1)
    expect(prismaMock.cardDesign.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.cardDesign.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ id: 'good' })
      })
    )
  })

  it('rejects when community_id not set', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({})

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const res = await ImportPost(req)

    expect(res.status).toBe(400)
  })

  it('handles veintiuno.lat fetch failure', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'comm-1'
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Not Found', { status: 404 })
    )

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const res = await ImportPost(req)

    expect(res.status).toBe(500)
  })

  it('rejects callers without CARD_DESIGNS_WRITE', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    const res = await ImportPost(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })

  it('dedups against the fetched catalog IDs, not the static mock array', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'btc-isla'
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'veintiuno-1',
            communityId: 'btc-isla',
            imageUrl: 'https://img.com/1.png',
            description: 'Design 1'
          },
          {
            id: 'veintiuno-2',
            communityId: 'btc-isla',
            imageUrl: 'https://img.com/2.png',
            description: 'Design 2'
          }
        ]),
        { status: 200 }
      )
    )

    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.cardDesign.create).mockImplementation((async ({
      data
    }: any) => ({ ...data, createdAt: new Date() })) as any)

    const req = createNextRequest('/api/card-designs/import', {
      method: 'POST'
    })
    await assertResponse(await ImportPost(req), 200)

    // The dedup query must probe the IDs actually being inserted (the fetched
    // `veintiuno-N` ids), not the static local `mockCardDesignData` ids
    // (`design-001`…). Those namespaces are disjoint, so probing the mock ids
    // would never protect against re-inserting fetched rows.
    expect(prismaMock.cardDesign.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['veintiuno-1', 'veintiuno-2'] } },
        select: { id: true }
      })
    )
  })

  it('is idempotent: a re-sync returns 200 with imported: 0 (not a 500)', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({
      is_community: 'true',
      community_id: 'btc-isla'
    })

    const catalog = [
      {
        id: 'veintiuno-1',
        communityId: 'btc-isla',
        imageUrl: 'https://img.com/1.png',
        description: 'Design 1'
      },
      {
        id: 'veintiuno-2',
        communityId: 'btc-isla',
        imageUrl: 'https://img.com/2.png',
        description: 'Design 2'
      }
    ]
    // A fresh Response per call: the route consumes the body via `res.json()`,
    // and a Response body can only be read once, so a single shared instance
    // would throw "body already consumed" on the second sync.
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify(catalog), { status: 200 })
    )

    // Stateful Prisma mock backed by a Set. The `id` primary-key constraint is
    // enforced (a second `create` of the same id throws Prisma P2002, like the
    // real DB) and `findMany` returns the ids from the `in:` list that are
    // already stored — mirroring how a real dedup query behaves against rows
    // the first sync inserted.
    const store = new Set<string>()
    vi.mocked(prismaMock.cardDesign.findMany).mockImplementation((async (
      args: any
    ) => {
      const ids: string[] = args?.where?.id?.in ?? []
      return ids.filter(id => store.has(id)).map(id => ({ id }))
    }) as any)
    vi.mocked(prismaMock.cardDesign.create).mockImplementation((async ({
      data
    }: any) => {
      if (store.has(data.id)) {
        throw Object.assign(
          new Error('Unique constraint failed on the primary key'),
          { code: 'P2002', clientVersion: '6.0.0' }
        )
      }
      store.add(data.id)
      return { ...data, createdAt: new Date() }
    }) as any)

    const req = () =>
      createNextRequest('/api/card-designs/import', { method: 'POST' })

    // First sync: nothing exists yet, both designs are inserted.
    const firstBody: any = await assertResponse(await ImportPost(req()), 200)
    expect(firstBody.imported).toBe(2)
    expect(firstBody.skipped).toBe(0)

    // Second sync: the dedup query now sees the inserted `veintiuno-N` ids,
    // filters them out, and the route returns the "already up to date" 200
    // instead of trying to re-insert and colliding on the primary key.
    const secondBody: any = await assertResponse(await ImportPost(req()), 200)
    expect(secondBody.imported).toBe(0)
    expect(secondBody.skipped).toBe(2)

    // `create` ran exactly twice (the first sync's two inserts); the second
    // sync attempted no re-inserts.
    expect(prismaMock.cardDesign.create).toHaveBeenCalledTimes(2)
  })
})

describe('POST /api/card-designs/import-veintiuno', () => {
  const catalog = [
    // title wins over description as the design name.
    {
      id: 'veintiuno-1',
      communityId: 'a',
      imageUrl: 'https://v.lat/1.png',
      title: '#1 - A - artist',
      description: 'One'
    },
    {
      id: 'veintiuno-2',
      communityId: 'b',
      imageUrl: 'https://v.lat/2.png',
      title: 'Two'
    },
    // No filtering by community: a card from any community is imported.
    { id: 'veintiuno-3', communityId: 'c', imageUrl: 'https://v.lat/3.png' },
    // Malformed (no image) — skipped.
    { id: 'bad', communityId: 'c' }
  ]

  function mockCatalog() {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(catalog), { status: 200 })
    )
  }

  it('upserts the whole catalog (all communities) on lawallet.io', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lawallet.io' })
    mockCatalog()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([]) // none exist yet
    vi.mocked(prismaMock.cardDesign.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const body: any = await assertResponse(await ImportVeintiunoPost(req), 200)

    expect(body.success).toBe(true)
    expect(body.imported).toBe(3) // the 3 valid cards; the malformed one is skipped
    expect(vi.mocked(globalThis.fetch).mock.calls[0][1]?.signal).toBeInstanceOf(
      AbortSignal
    )
    expect(body.updated).toBe(0)
    expect(prismaMock.cardDesign.upsert).toHaveBeenCalledTimes(3)
  })

  it('reports existing designs as updated, not imported', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lawallet.io' })
    mockCatalog()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([
      { id: 'veintiuno-1' }
    ] as any)
    vi.mocked(prismaMock.cardDesign.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const body: any = await assertResponse(await ImportVeintiunoPost(req), 200)

    expect(body.imported).toBe(2)
    expect(body.updated).toBe(1)
  })

  it('allows the full catalog importer on non-lawallet domains in development', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lacrypta.ar' })
    mockCatalog()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.cardDesign.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const body: any = await assertResponse(await ImportVeintiunoPost(req), 200)

    expect(body.success).toBe(true)
    expect(body.imported).toBe(3)
    expect(prismaMock.cardDesign.upsert).toHaveBeenCalledTimes(3)
  })

  it('drops catalog entries whose imageUrl is not http(s)', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lawallet.io' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          { id: 'ok', imageUrl: 'https://v.lat/ok.png', title: 'OK' },
          { id: 'xss', imageUrl: 'javascript:alert(1)', title: 'Bad' },
          {
            id: 'inline',
            imageUrl: 'data:image/svg+xml,<svg onload="alert(1)"/>',
            title: 'Bad'
          },
          { id: 'local', imageUrl: 'file:///etc/passwd', title: 'Bad' }
        ]),
        { status: 200 }
      )
    )
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.cardDesign.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const body: any = await assertResponse(await ImportVeintiunoPost(req), 200)

    expect(body.imported).toBe(1)
    expect(prismaMock.cardDesign.upsert).toHaveBeenCalledTimes(1)
    expect(prismaMock.cardDesign.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'ok' } })
    )
  })

  it('rejects when the instance domain is not lawallet.io', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lacrypta.ar' })

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const res = await ImportVeintiunoPost(req)

    expect(res.status).toBe(400)
    expect(globalThis.fetch).not.toHaveBeenCalled?.()
  })

  it('returns 500 when the catalog fetch fails', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lawallet.io' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('nope', { status: 502 })
    )

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const res = await ImportVeintiunoPost(req)

    expect(res.status).toBe(500)
  })

  it('uses the card title as the design name (over description)', async () => {
    mockAdmin()
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lawallet.io' })
    mockCatalog()
    vi.mocked(prismaMock.cardDesign.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.cardDesign.upsert).mockResolvedValue({} as any)

    await assertResponse(
      await ImportVeintiunoPost(
        createNextRequest('/api/card-designs/import-veintiuno', {
          method: 'POST'
        })
      ),
      200
    )

    const call = vi
      .mocked(prismaMock.cardDesign.upsert)
      .mock.calls.find(([arg]: any) => arg.where.id === 'veintiuno-1')
    expect((call?.[0] as any).create.description).toBe('#1 - A - artist')
    expect((call?.[0] as any).update.description).toBe('#1 - A - artist')
  })

  it('rejects callers without CARD_DESIGNS_WRITE', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'POST'
    })
    const res = await ImportVeintiunoPost(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('DELETE /api/card-designs/import-veintiuno', () => {
  it('removes unused veintiuno designs and reports counts', async () => {
    mockAdmin()
    vi.mocked(prismaMock.cardDesign.count).mockResolvedValue(3) // 3 veintiuno designs exist
    vi.mocked(prismaMock.cardDesign.deleteMany).mockResolvedValue({
      count: 2
    } as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'DELETE'
    })
    const body: any = await assertResponse(
      await RemoveVeintiunoDelete(req),
      200
    )

    expect(body.removed).toBe(2)
    expect(body.skipped).toBe(1) // one is still used by a card
    // Only deletes veintiuno-prefixed designs that no card depends on.
    expect(prismaMock.cardDesign.deleteMany).toHaveBeenCalledWith({
      where: { id: { startsWith: 'veintiuno-' }, cards: { none: {} } }
    })
  })

  it('reports zero when there is nothing to remove', async () => {
    mockAdmin()
    vi.mocked(prismaMock.cardDesign.count).mockResolvedValue(0)
    vi.mocked(prismaMock.cardDesign.deleteMany).mockResolvedValue({
      count: 0
    } as any)

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'DELETE'
    })
    const body: any = await assertResponse(
      await RemoveVeintiunoDelete(req),
      200
    )

    expect(body.removed).toBe(0)
    expect(body.skipped).toBe(0)
  })

  it('rejects callers without CARD_DESIGNS_WRITE', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/card-designs/import-veintiuno', {
      method: 'DELETE'
    })
    const res = await RemoveVeintiunoDelete(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})
