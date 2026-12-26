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
/** Rows a test adds itself: `q=${tag}` keeps matching the five of `beforeAll`. */
const own = `amove${randomUUID().replace(/-/g, '').slice(0, 12)}`
const day = (n: number) => new Date(Date.UTC(2026, 0, n))

type Row = { username: string; isPrimary: boolean; pubkey: string }
type Page = { items: Row[]; nextCursor: string | null }

async function get(path: string, status = 200) {
  const { GET } = await import('@/app/api/lightning-addresses/route')
  const res = await GET(new Request(`http://localhost${path}`))
  expect(res.status).toBe(status)
  return res.json()
}

const page = (q: string, limit: number, cursor: string | null): Promise<Page> =>
  get(
    `/api/lightning-addresses?limit=${limit}&q=${q}${
      cursor ? `&cursor=${cursor}` : ''
    }`
  )
const usernames = (body: Page) => body.items.map(address => address.username)

async function walk(limit: number, q = tag, cursor: string | null = null) {
  const seen: string[] = []
  for (let n = 0; n < 6; n++) {
    const body = await page(q, limit, cursor)
    expect(body.items.length).toBeLessThanOrEqual(limit)
    seen.push(...usernames(body))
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
    const owners = [alice, bob]

    /**
     * Addresses `${own}${mark}${suffix}`, newest first by `days`, each with an
     * owner of its own: a user holds at most one primary address. Returns the
     * search that matches them and their usernames.
     */
    async function seed(
      mark: string,
      rows: [suffix: string, days: number, isPrimary?: boolean][]
    ) {
      const q = `${own}${mark}`
      for (const [suffix, days, isPrimary = false] of rows) {
        const id = `${q}-${suffix}`
        owners.push(id)
        await mocks.db.user.create({
          data: {
            id,
            pubkey: `pk${q}${suffix}`.padEnd(64, '0'),
            lightningAddresses: {
              create: {
                username: `${q}${suffix}`,
                isPrimary,
                createdAt: day(days)
              }
            }
          }
        })
      }
      return { q, names: rows.map(([suffix]) => `${q}${suffix}`) }
    }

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
      await mocks.db.user.deleteMany({ where: { id: { in: owners } } })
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

    it('shows the rest of the list when a primary address already read is demoted', async () => {
      // p2 is the oldest of the six: once demoted it sorts last.
      const { q, names } = await seed('dem', [
        ['p1', 9, true],
        ['p2', 1, true],
        ['a', 8],
        ['b', 7],
        ['c', 6],
        ['d', 5]
      ])
      const [p1, p2, a, b, c] = names

      const first = await page(q, 2, null)
      expect(usernames(first)).toEqual([p1, p2])
      await mocks.db.lightningAddress.update({
        where: { username: p2 },
        data: { isPrimary: false }
      })

      const second = await page(q, 2, first.nextCursor)
      expect(usernames(second)).toEqual([a, b])
      const seen = [
        ...usernames(first),
        ...usernames(second),
        ...(await walk(2, q, second.nextCursor))
      ]
      expect(seen).toEqual(expect.arrayContaining([a, b, c]))
      // Only the address that moved may be met twice.
      const repeated = seen.filter((u, i) => seen.indexOf(u) !== i)
      expect(repeated.filter(u => u !== p2)).toEqual([])
    })

    it('repeats no address when the cursor row becomes primary', async () => {
      const { q, names } = await seed('pro', [
        ['p1', 9, true],
        ['p2', 8, true],
        ['a', 7],
        ['b', 6],
        ['c', 5],
        ['d', 4]
      ])
      const [p1, p2, a, b, c, d] = names

      const first = await page(q, 2, null)
      const second = await page(q, 2, first.nextCursor)
      expect([...usernames(first), ...usernames(second)]).toEqual([
        p1,
        p2,
        a,
        b
      ])
      await mocks.db.lightningAddress.update({
        where: { username: b },
        data: { isPrimary: true }
      })

      const third = await page(q, 2, second.nextCursor)
      expect(third).toMatchObject({
        items: [{ username: c }, { username: d }],
        nextCursor: null
      })
    })

    it('carries on when the cursor row was deleted between two pages', async () => {
      const { q, names } = await seed('del', [
        ['r1', 4],
        ['r2', 3],
        ['r3', 2],
        ['r4', 1]
      ])

      const first = await page(q, 2, null)
      expect(usernames(first)).toEqual([names[0], names[1]])
      await mocks.db.lightningAddress.delete({ where: { username: names[1] } })

      const second = await page(q, 2, first.nextCursor)
      expect(second).toMatchObject({
        items: [{ username: names[2] }, { username: names[3] }],
        nextCursor: null
      })
    })

    it('skips nothing when the cursor row stops matching the search', async () => {
      // Found through their owner's pubkey only: no username holds `q`.
      const q = `${own}own`
      const [owner, other] = [`${q}-user`, `${own}-elsewhere`]
      owners.push(owner, other)
      await mocks.db.user.createMany({
        data: [
          { id: owner, pubkey: `pk${q}`.padEnd(64, '0') },
          { id: other, pubkey: `pk${own}elsewhere`.padEnd(64, '0') }
        ]
      })
      const names = [4, 3, 2, 1].map(n => `${own}mv${n}`)
      await mocks.db.lightningAddress.createMany({
        data: names.map((username, i) => ({
          username,
          userId: owner,
          createdAt: day(4 - i)
        }))
      })

      const first = await page(q, 2, null)
      expect(usernames(first)).toEqual([names[0], names[1]])
      // The second address changes owner, as an account merge does.
      await mocks.db.lightningAddress.update({
        where: { username: names[1] },
        data: { userId: other }
      })

      const second = await page(q, 2, first.nextCursor)
      expect(usernames(second)).toEqual([names[2], names[3]])
    })

    it('matches the search literally, and a pasted `name@domain` by its name', async () => {
      const { q, names } = await seed('lit', [
        ['a_1', 2],
        ['ax1', 1]
      ])

      const underscore: Row[] = await get(`/api/lightning-addresses?q=${q}a_1`)
      expect(underscore.map(address => address.username)).toEqual([names[0]])
      expect(await get(`/api/lightning-addresses?q=${q}a%251`)).toEqual([])

      const pasted: Row[] = await get(
        `/api/lightning-addresses?q=${names[1]}@anything.example`
      )
      expect(pasted.map(address => address.username)).toEqual([names[1]])
    })

    it('answers 400, not an empty page, to a cursor it did not issue', async () => {
      // A bare username is what this list's cursor used to be.
      await get(
        `/api/lightning-addresses?limit=2&cursor=${name('alicemain')}`,
        400
      )
      const users = Buffer.from(
        JSON.stringify(['users', day(1).toISOString(), alice])
      ).toString('base64url')
      await get(`/api/lightning-addresses?limit=2&cursor=${users}`, 400)

      const { nextCursor } = await page(tag, 2, null)
      await get(`/api/lightning-addresses?q=${tag}&cursor=${nextCursor}`, 400)
    })
  }
)
