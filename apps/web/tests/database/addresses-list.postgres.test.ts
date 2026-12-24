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
const tag = `alist${randomUUID().replace(/-/g, '').slice(0, 12)}`
const name = (suffix: string) => `${tag}${suffix}`
const alice = `${tag}-user-alice`
const bob = `${tag}-user-bob`
const bobPubkey = `pk${tag}bob`.padEnd(64, '0')

type Row = { username: string; isPrimary: boolean; pubkey: string }
type Page = { items: Row[]; nextCursor: string | null }

async function get(path: string) {
  const { GET } = await import('@/app/api/lightning-addresses/route')
  const res = await GET(new Request(`http://localhost${path}`))
  expect(res.status).toBe(200)
  return res.json()
}

async function walk(limit: number) {
  const seen: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < 6; page++) {
    const body: Page = await get(
      `/api/lightning-addresses?limit=${limit}&q=${tag}${
        cursor ? `&cursor=${cursor}` : ''
      }`
    )
    expect(body.items.length).toBeLessThanOrEqual(limit)
    seen.push(...body.items.map(address => address.username))
    cursor = body.nextCursor
    if (!cursor) break
  }
  expect(cursor).toBeNull()
  return seen
}

describe.skipIf(!runDatabaseTests)(
  'GET /api/lightning-addresses against PostgreSQL',
  () => {
    // Primary addresses first, then newest first; `b` and `c` share a
    // createdAt, so the username decides between them.
    const expected = [
      name('bobmain'),
      name('alicemain'),
      name('c'),
      name('b'),
      name('old')
    ]

    beforeAll(async () => {
      mocks.db = createPrismaClient(databaseUrl!)
      await mocks.db.user.createMany({
        data: [
          { id: alice, pubkey: `pk${tag}alice`.padEnd(64, '0') },
          { id: bob, pubkey: bobPubkey }
        ]
      })
      const day = (n: number) => new Date(Date.UTC(2026, 0, n))
      await mocks.db.lightningAddress.createMany({
        data: [
          {
            username: name('alicemain'),
            userId: alice,
            isPrimary: true,
            createdAt: day(1)
          },
          { username: name('b'), userId: alice, createdAt: day(5) },
          { username: name('c'), userId: alice, createdAt: day(5) },
          {
            username: name('bobmain'),
            userId: bob,
            isPrimary: true,
            createdAt: day(3)
          },
          { username: name('old'), userId: bob, createdAt: day(2) }
        ]
      })
    })

    afterAll(async () => {
      // Addresses go with their users (onDelete: Cascade).
      await mocks.db.user.deleteMany({ where: { id: { in: [alice, bob] } } })
      await mocks.db.$disconnect()
    })

    it('walks every matching address exactly once, whatever the page size', async () => {
      // 2 puts a boundary between primaries and the rest; 3 puts one between
      // the two rows that share a createdAt.
      expect(await walk(2)).toEqual(expected)
      expect(await walk(3)).toEqual(expected)
    })

    it('returns the same rows unpaged, and finds addresses by owner pubkey', async () => {
      const all: Row[] = await get(`/api/lightning-addresses?q=${tag}`)
      expect(all.map(address => address.username)).toEqual(expected)

      const byPubkey: Row[] = await get(
        `/api/lightning-addresses?q=${bobPubkey.slice(0, 22).toUpperCase()}`
      )
      expect(byPubkey).toEqual([
        expect.objectContaining({
          username: name('bobmain'),
          isPrimary: true,
          pubkey: bobPubkey
        }),
        expect.objectContaining({ username: name('old'), isPrimary: false })
      ])

      const byName: Page = await get(
        `/api/lightning-addresses?limit=10&q=${tag.toUpperCase()}OLD`
      )
      expect(byName).toMatchObject({
        items: [{ username: name('old') }],
        nextCursor: null
      })
    })
  }
)
