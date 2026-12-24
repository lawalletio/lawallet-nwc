import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const mocks = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }))

vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return mocks.db
  }
}))
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ logLevel: 'silent', maintenance: { enabled: false } })
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

/** Marks this run's rows: the table is shared with the other tier tests. */
const tag = `ulist${randomUUID().replace(/-/g, '').slice(0, 12)}`
const hex = (n: number) => `${tag}${String(n).padStart(4, '0')}`.padEnd(64, '0')

async function get(path: string) {
  const { GET } = await import('@/app/api/users/route')
  const res = await GET(new Request(`http://localhost${path}`), undefined)
  expect(res.status).toBe(200)
  return res.json()
}

describe.skipIf(!runDatabaseTests)('GET /api/users against PostgreSQL', () => {
  const ids: string[] = []

  beforeAll(async () => {
    mocks.db = createPrismaClient(databaseUrl!)
    // Five users; 1 and 2 share a createdAt so the id tie-break is exercised.
    const createdAt = [5, 5, 3, 2, 1].map(
      day => new Date(Date.UTC(2026, 0, day))
    )
    for (let n = 0; n < 5; n++) {
      const user = await mocks.db.user.create({
        data: {
          id: randomUUID(),
          pubkey: hex(n),
          role: n === 0 ? 'ADMIN' : 'USER',
          createdAt: createdAt[n]
        }
      })
      ids.push(user.id)
    }
    // User 1: a primary address. User 2: one live wallet. User 3: revoked only.
    await mocks.db.lightningAddress.create({
      data: { username: `${tag}alice`, userId: ids[1], isPrimary: true }
    })
    await mocks.db.remoteWallet.createMany({
      data: [
        { userId: ids[2], name: 'live', type: 'NWC', config: {} },
        {
          userId: ids[3],
          name: 'gone',
          type: 'NWC',
          config: {},
          status: 'REVOKED'
        }
      ]
    })
  })

  afterAll(async () => {
    await mocks.db.user.deleteMany({ where: { id: { in: ids } } })
    await mocks.db.$disconnect()
  })

  it('walks every matching user exactly once, two per page', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 5; page++) {
      const body: { items: { id: string }[]; nextCursor: string | null } =
        await get(
          `/api/users?limit=2&q=${tag}${cursor ? `&cursor=${cursor}` : ''}`
        )
      expect(body.items.length).toBeLessThanOrEqual(2)
      seen.push(...body.items.map(user => user.id))
      cursor = body.nextCursor
      if (!cursor) break
    }

    expect(cursor).toBeNull()
    expect([...seen].sort()).toEqual([...ids].sort())
    // Newest first; the two with the same createdAt come out in id order.
    const [first, second] = [ids[0], ids[1]].sort().reverse()
    expect(seen).toEqual([first, second, ids[2], ids[3], ids[4]])
  })

  it('returns the same rows unpaged, and finds a user by primary address', async () => {
    const all: { id: string }[] = await get(`/api/users?q=${tag}`)
    expect(all).toHaveLength(5)

    const byAddress = await get(`/api/users?q=${tag.toUpperCase()}ALICE`)
    expect(byAddress).toEqual([
      expect.objectContaining({
        id: ids[1],
        primaryAddress: `${tag}alice`,
        addressCount: 1,
        hasNwc: false
      })
    ])
  })

  it('counts admins, address holders and users with a usable wallet', async () => {
    const { GET } = await import('@/app/api/users/counts/route')
    const before = await (
      await GET(new Request('http://localhost/api/users/counts'), undefined)
    ).json()

    // Counts are global, so compare against the same rows read through Prisma.
    const [total, admins, withAddress, withNwc] = await Promise.all([
      mocks.db.user.count(),
      mocks.db.user.count({ where: { role: 'ADMIN' } }),
      mocks.db.user.count({ where: { lightningAddresses: { some: {} } } }),
      mocks.db.user.count({
        where: { remoteWallets: { some: { status: { not: 'REVOKED' } } } }
      })
    ])
    expect(before).toEqual({ total, admins, withAddress, withNwc })
    expect(before.admins).toBeGreaterThanOrEqual(1)
    expect(before.withNwc).toBeGreaterThanOrEqual(1)
  })
})
