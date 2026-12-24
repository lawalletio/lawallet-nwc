import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  /** The account the next request is signed in as. */
  userId: ''
}))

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
  authenticate: vi.fn(async () => ({ pubkey: 'f'.repeat(64) }))
}))
vi.mock('@/lib/auth/account', () => ({
  requireUserId: vi.fn(async () => mocks.userId)
}))

/** Marks this run's rows: the tables are shared with the other tier tests. */
const tag = `olist${randomUUID().replace(/-/g, '').slice(0, 12)}`
const owner = `${tag}-owner`
const stranger = `${tag}-stranger`
/** Every user this run made; their links and vouchers go with them. */
const users = [owner, stranger]
const id = (kind: string, n: number) => `${tag}-${kind}-${n}`
// Rows 0 and 1 share a createdAt so the id tie-break is exercised.
const createdAt = [5, 5, 3, 2, 1].map(day => new Date(Date.UTC(2026, 0, day)))
const newestFirst = (kind: string) => [1, 0, 2, 3, 4].map(n => id(kind, n))

type Page = { items: { id: string }[]; nextCursor: string | null }

async function get(
  route: 'withdraw-links' | 'wallet/vouchers',
  query: string,
  as = owner,
  status = 200
) {
  mocks.userId = as
  const { GET } =
    route === 'withdraw-links'
      ? await import('@/app/api/withdraw-links/route')
      : await import('@/app/api/wallet/vouchers/route')
  const res = await GET(new Request(`http://localhost/api/${route}${query}`))
  expect(res.status).toBe(status)
  return res.json()
}

const link = (linkId: string, userId: string, at: Date) => ({
  id: linkId,
  userId,
  walletId: 'source-wallet',
  amountSats: 1000,
  expiresAt: new Date(Date.UTC(2030, 0, 1)),
  tokenHash: randomBytes(32).toString('hex'),
  tokenEnc: 'sealed',
  createdAt: at
})
const voucher = (voucherId: string, userId: string, at: Date) => ({
  id: voucherId,
  userId,
  nonce: voucherId,
  name: 'Coupon',
  merchantPubkey: 'c'.repeat(64),
  servicePubkey: 'd'.repeat(64),
  claimUrl: 'https://merchant.example/claim',
  depositedBy: 'd'.repeat(64),
  createdAt: at
})

/**
 * A user of its own with four rows, newest first, so a test can delete or
 * change one without touching the rows the other tests walk.
 */
async function fourRows(kind: 'link' | 'voucher', mark: string) {
  const userId = `${tag}-${mark}`
  users.push(userId)
  await mocks.db.user.create({
    data: { id: userId, pubkey: randomBytes(32).toString('hex') }
  })
  const ids = [1, 2, 3, 4].map(n => `${userId}-${n}`)
  const at = (n: number) => new Date(Date.UTC(2025, 0, 5 - n))
  if (kind === 'link') {
    await mocks.db.withdrawLink.createMany({
      data: ids.map((rowId, n) => link(rowId, userId, at(n)))
    })
  } else {
    await mocks.db.voucher.createMany({
      data: ids.map((rowId, n) => voucher(rowId, userId, at(n)))
    })
  }
  return { userId, ids }
}

async function walk(route: 'withdraw-links' | 'wallet/vouchers') {
  const seen: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < 5; page++) {
    const body: Page = await get(
      route,
      `?limit=2${cursor ? `&cursor=${cursor}` : ''}`
    )
    expect(body.items.length).toBeLessThanOrEqual(2)
    seen.push(...body.items.map(row => row.id))
    cursor = body.nextCursor
    if (!cursor) break
  }
  expect(cursor).toBeNull()
  return seen
}

describe.skipIf(!runDatabaseTests)(
  'the caller’s own lists against PostgreSQL',
  () => {
    beforeAll(async () => {
      mocks.db = createPrismaClient(databaseUrl!)
      await mocks.db.user.createMany({
        data: [owner, stranger].map(userId => ({
          id: userId,
          pubkey: randomBytes(32).toString('hex')
        }))
      })
      // The stranger's rows: one newer than all of the owner's, one in the
      // middle of the owner's timeline.
      const newest = new Date(Date.UTC(2026, 0, 6))
      const middle = new Date(Date.UTC(2026, 0, 4))
      await mocks.db.withdrawLink.createMany({
        data: [
          ...createdAt.map((at, n) => link(id('link', n), owner, at)),
          link(id('link', 8), stranger, newest),
          link(id('link', 9), stranger, middle)
        ]
      })
      await mocks.db.voucher.createMany({
        data: [
          ...createdAt.map((at, n) => voucher(id('voucher', n), owner, at)),
          voucher(id('voucher', 8), stranger, newest),
          voucher(id('voucher', 9), stranger, middle)
        ]
      })
      await mocks.db.voucher.update({
        where: { id: id('voucher', 4) },
        data: { status: 'CLAIMED' }
      })
    })

    afterAll(async () => {
      // Links and vouchers go with their users (onDelete: Cascade).
      await mocks.db.user.deleteMany({ where: { id: { in: users } } })
      await mocks.db.$disconnect()
    })

    it.each(['withdraw-links', 'wallet/vouchers'] as const)(
      '%s: walks the caller’s rows exactly once, two per page, and never the stranger’s',
      async route => {
        const kind = route === 'withdraw-links' ? 'link' : 'voucher'
        expect(await walk(route)).toEqual(newestFirst(kind))

        const all: { id: string }[] = await get(route, '')
        expect(all.map(row => row.id)).toEqual(newestFirst(kind))
      }
    )

    it.each(['withdraw-links', 'wallet/vouchers'] as const)(
      '%s: a cursor from somebody else’s list is only a position in the caller’s own rows',
      async route => {
        const kind = route === 'withdraw-links' ? 'link' : 'voucher'
        // The owner's cursor after two rows: a position on 5 January.
        const mine: Page = await get(route, '?limit=2')
        expect(mine.nextCursor).not.toBeNull()

        // The stranger sends it: their own row older than that, nothing else.
        // Not their newer row, and never one of the owner's.
        const theirs: Page = await get(
          route,
          `?limit=5&cursor=${mine.nextCursor}`,
          stranger
        )
        expect(theirs).toEqual({
          items: [expect.objectContaining({ id: id(kind, 9) })],
          nextCursor: null
        })

        // And back: the stranger's cursor leaves the owner in the owner's rows.
        const first: Page = await get(route, '?limit=1', stranger)
        expect(first.items.map(row => row.id)).toEqual([id(kind, 8)])
        const back: Page = await get(
          route,
          `?limit=5&cursor=${first.nextCursor}`
        )
        expect(back.items.map(row => row.id)).toEqual(newestFirst(kind))
      }
    )

    it.each([
      ['withdraw-links', 'link'],
      ['wallet/vouchers', 'voucher']
    ] as const)(
      '%s: carries on when the cursor row was deleted between two pages',
      async (route, kind) => {
        const { userId, ids } = await fourRows(kind, `${kind}-del`)

        const first: Page = await get(route, '?limit=2', userId)
        expect(first.items.map(row => row.id)).toEqual(ids.slice(0, 2))
        // These links were never claimed, so nothing else hangs off the row.
        if (kind === 'link') {
          await mocks.db.withdrawLink.delete({ where: { id: ids[1] } })
        } else {
          await mocks.db.voucher.delete({ where: { id: ids[1] } })
        }

        const second: Page = await get(
          route,
          `?limit=2&cursor=${first.nextCursor}`,
          userId
        )
        expect(second.items.map(row => row.id)).toEqual(ids.slice(2))
        expect(second.nextCursor).toBeNull()
      }
    )

    it('vouchers: skips nothing when the cursor row leaves the status filter', async () => {
      const { userId, ids } = await fourRows('voucher', 'voucher-mov')

      const first: Page = await get(
        'wallet/vouchers',
        '?limit=2&status=MINTED',
        userId
      )
      expect(first.items.map(row => row.id)).toEqual(ids.slice(0, 2))
      // The second one starts a transfer: it is no longer MINTED.
      await mocks.db.voucher.update({
        where: { id: ids[1] },
        data: { status: 'TRANSFER_PENDING' }
      })

      const second: Page = await get(
        'wallet/vouchers',
        `?limit=2&status=MINTED&cursor=${first.nextCursor}`,
        userId
      )
      expect(second.items.map(row => row.id)).toEqual(ids.slice(2))
    })

    it('answers 400, not an empty page, to a cursor the list did not issue', async () => {
      const links: Page = await get('withdraw-links', '?limit=2')
      const vouchers: Page = await get('wallet/vouchers', '?limit=2')

      // Each list refuses the other's cursor, a bare row id, and garbage.
      for (const cursor of [vouchers.nextCursor, id('link', 1), 'garbage']) {
        await get('withdraw-links', `?limit=2&cursor=${cursor}`, owner, 400)
      }
      for (const cursor of [links.nextCursor, id('voucher', 1), 'garbage']) {
        await get('wallet/vouchers', `?limit=2&cursor=${cursor}`, owner, 400)
      }
      // A cursor is a position in a paged walk: without `limit` it is refused.
      await get('withdraw-links', `?cursor=${links.nextCursor}`, owner, 400)
      await get('wallet/vouchers', `?cursor=${vouchers.nextCursor}`, owner, 400)
    })

    it('vouchers: pages inside a status filter', async () => {
      const minted: Page = await get(
        'wallet/vouchers',
        '?limit=3&status=MINTED'
      )
      expect(minted.items.map(row => row.id)).toEqual(
        newestFirst('voucher').slice(0, 3)
      )
      const rest: Page = await get(
        'wallet/vouchers',
        `?limit=3&status=MINTED&cursor=${minted.nextCursor}`
      )
      // Voucher 4 is CLAIMED, so the MINTED list ends at voucher 3.
      expect(rest).toMatchObject({
        items: [{ id: id('voucher', 3) }],
        nextCursor: null
      })
    })
  }
)
