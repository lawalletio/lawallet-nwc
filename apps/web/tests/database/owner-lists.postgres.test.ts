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
  resolveAccountId: vi.fn(async () => mocks.userId),
  resolveAccountByPubkey: vi.fn(async () => ({ id: mocks.userId }))
}))

const tag = `olist${randomUUID().replace(/-/g, '').slice(0, 12)}`
const owner = `${tag}-owner`
const stranger = `${tag}-stranger`
const id = (kind: string, n: number) => `${tag}-${kind}-${n}`
// Rows 0 and 1 share a createdAt so the id tie-break is exercised.
const createdAt = [5, 5, 3, 2, 1].map(day => new Date(Date.UTC(2026, 0, day)))
const newestFirst = (kind: string) => [1, 0, 2, 3, 4].map(n => id(kind, n))

type Page = { items: { id: string }[]; nextCursor: string | null }

async function get(
  route: 'withdraw-links' | 'wallet/vouchers',
  query: string,
  as = owner
) {
  mocks.userId = as
  const { GET } =
    route === 'withdraw-links'
      ? await import('@/app/api/withdraw-links/route')
      : await import('@/app/api/wallet/vouchers/route')
  const res = await GET(new Request(`http://localhost/api/${route}${query}`))
  expect(res.status).toBe(200)
  return res.json()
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
      // The stranger's rows sit in the middle of the owner's timeline.
      const middle = new Date(Date.UTC(2026, 0, 4))
      await mocks.db.withdrawLink.createMany({
        data: [
          ...createdAt.map((at, n) => link(id('link', n), owner, at)),
          link(id('link', 9), stranger, middle)
        ]
      })
      await mocks.db.voucher.createMany({
        data: [
          ...createdAt.map((at, n) => voucher(id('voucher', n), owner, at)),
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
      await mocks.db.user.deleteMany({
        where: { id: { in: [owner, stranger] } }
      })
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
      '%s: a cursor that is somebody else’s row reads as a missing one',
      async route => {
        const kind = route === 'withdraw-links' ? 'link' : 'voucher'
        const foreign: Page = await get(route, `?limit=2&cursor=${id(kind, 9)}`)
        const missing: Page = await get(route, `?limit=2&cursor=${tag}-nope`)

        expect(missing).toEqual({ items: [], nextCursor: null })
        expect(foreign).toEqual(missing)
      }
    )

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
