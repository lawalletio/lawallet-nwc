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
const tag = `clist${randomUUID().replace(/-/g, '').slice(0, 12)}`
const cardId = (n: number) => `${tag}-card-${n}`
const designA = `${tag}-design-a`
const designB = `${tag}-design-b`
const alice = `${tag}-user-alice`
const bob = `${tag}-user-bob`

type Row = { id: string; masterCardId: string | null; username?: string }

async function get(path: string) {
  const { GET } = await import('@/app/api/cards/route')
  const res = await GET(new Request(`http://localhost${path}`))
  expect(res.status).toBe(200)
  return res.json()
}

describe.skipIf(!runDatabaseTests)('GET /api/cards against PostgreSQL', () => {
  beforeAll(async () => {
    mocks.db = createPrismaClient(databaseUrl!)
    await mocks.db.cardDesign.createMany({
      data: [designA, designB].map(id => ({
        id,
        imageUrl: 'https://example.test/card.png',
        description: id
      }))
    })
    await mocks.db.user.createMany({
      data: [
        { id: alice, pubkey: `pk${tag}alice`.padEnd(64, '0') },
        { id: bob, pubkey: `pk${tag}bob`.padEnd(64, '0') }
      ]
    })
    await mocks.db.lightningAddress.create({
      data: { username: `${tag}alice`, userId: alice, isPrimary: true }
    })
    const day = (n: number) => new Date(Date.UTC(2026, 0, n))
    // Cards 0 and 1 share a createdAt so the id tie-break is exercised. Alice
    // holds 0 and 3; her master (3) falls on a later page than 0.
    await mocks.db.card.createMany({
      data: [
        { id: cardId(0), designId: designA, createdAt: day(5), userId: alice },
        { id: cardId(1), designId: designA, createdAt: day(5) },
        { id: cardId(2), designId: designA, createdAt: day(3), userId: bob },
        {
          id: cardId(3),
          designId: designA,
          createdAt: day(2),
          userId: alice,
          kind: 'MASTER'
        },
        { id: cardId(4), designId: designB, createdAt: day(1) }
      ]
    })
  })

  afterAll(async () => {
    await mocks.db.card.deleteMany({
      where: { designId: { in: [designA, designB] } }
    })
    await mocks.db.user.deleteMany({ where: { id: { in: [alice, bob] } } })
    await mocks.db.cardDesign.deleteMany({
      where: { id: { in: [designA, designB] } }
    })
    await mocks.db.$disconnect()
  })

  it('walks every matching card exactly once, two per page', async () => {
    const seen: Row[] = []
    let cursor: string | null = null
    for (let page = 0; page < 5; page++) {
      const body: { items: Row[]; nextCursor: string | null } = await get(
        `/api/cards?limit=2&q=${tag}${cursor ? `&cursor=${cursor}` : ''}`
      )
      expect(body.items.length).toBeLessThanOrEqual(2)
      seen.push(...body.items)
      cursor = body.nextCursor
      if (!cursor) break
    }

    expect(cursor).toBeNull()
    // Newest first; the two with the same createdAt come out in id order.
    expect(seen.map(card => card.id)).toEqual([
      cardId(1),
      cardId(0),
      cardId(2),
      cardId(3),
      cardId(4)
    ])
    // Alice's master is on page 2, yet her card on page 1 points at it. Bob
    // has no master; unpaired cards have no holder.
    expect(seen.map(card => card.masterCardId)).toEqual([
      null,
      cardId(3),
      null,
      cardId(3),
      null
    ])
  })

  it('returns the same rows unpaged', async () => {
    const all: Row[] = await get(`/api/cards?q=${tag}`)
    expect(all.map(card => [card.id, card.masterCardId])).toEqual([
      [cardId(1), null],
      [cardId(0), cardId(3)],
      [cardId(2), null],
      [cardId(3), cardId(3)],
      [cardId(4), null]
    ])
  })

  it('finds cards by primary address, by pubkey and by design', async () => {
    const byAddress: Row[] = await get(`/api/cards?q=${tag.toUpperCase()}ALICE`)
    expect(byAddress.map(card => card.id)).toEqual([cardId(0), cardId(3)])
    expect(byAddress[0].username).toBe(`${tag}alice`)

    const byPubkey: Row[] = await get(`/api/cards?q=PK${tag.toUpperCase()}BOB`)
    expect(byPubkey.map(card => card.id)).toEqual([cardId(2)])

    const byDesign: { items: Row[]; nextCursor: string | null } = await get(
      `/api/cards?limit=10&designId=${designB}`
    )
    expect(byDesign).toMatchObject({
      items: [{ id: cardId(4) }],
      nextCursor: null
    })
  })
})
