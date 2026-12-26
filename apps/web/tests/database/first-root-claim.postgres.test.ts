import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The unique `Settings.name` is what decides the race, and a mocked Prisma has
// no constraints. Bind the shared client to the guarded URL so nothing here
// can write outside a disposable `_test` / `_e2e` database.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})

// The signature check is not what is under test: the caller names itself.
vi.mock('@/lib/admin-auth', () => ({
  validateNip98Auth: vi.fn(async (request: Request) =>
    request.headers.get('x-test-pubkey')
  )
}))

// Holds both callers after their "is there a root?" read and before either
// writes, so the race is the same on every run.
const barrier = vi.hoisted(() => {
  let waiting = 0
  let open!: () => void
  const opened = new Promise<void>(resolve => (open = resolve))
  return {
    wait: () => {
      if (++waiting === 2) open()
      return opened
    }
  }
})
vi.mock('@/lib/auth/account', async importActual => {
  const actual = await importActual<typeof import('@/lib/auth/account')>()
  return {
    ...actual,
    resolveAccountByPubkey: async (pubkey: string) => {
      await barrier.wait()
      return actual.resolveAccountByPubkey(pubkey)
    }
  }
})

import { prisma } from '@/lib/prisma'
import { POST } from '@/app/api/admin/assign/route'

const pubkey = () => (randomUUID() + randomUUID()).replaceAll('-', '')

describe.skipIf(!runDatabaseTests)('first root claim (Postgres)', () => {
  const callers = [
    { id: randomUUID(), pubkey: pubkey() },
    { id: randomUUID(), pubkey: pubkey() }
  ]
  let previousRoot: { name: string; value: string } | null = null

  beforeAll(async () => {
    previousRoot = await prisma.settings.findUnique({
      where: { name: 'root' },
      select: { name: true, value: true }
    })
    await prisma.settings.deleteMany({ where: { name: 'root' } })
    // Existing accounts: creating one would mint a courtesy wallet.
    await prisma.user.createMany({ data: callers })
  })

  afterAll(async () => {
    await prisma.settings.deleteMany({ where: { name: 'root' } })
    if (previousRoot) await prisma.settings.create({ data: previousRoot })
    await prisma.user.deleteMany({
      where: { id: { in: callers.map(c => c.id) } }
    })
    await prisma.$disconnect()
  })

  it('lets exactly one of two concurrent first callers become root', async () => {
    const responses = await Promise.all(
      callers.map(caller =>
        POST(
          new Request('http://localhost/api/admin/assign', {
            method: 'POST',
            headers: { 'x-test-pubkey': caller.pubkey }
          })
        )
      )
    )

    expect(responses.map(r => r.status).sort()).toEqual([200, 403])

    const winner = callers[responses.findIndex(r => r.status === 200)]
    const root = await prisma.settings.findUnique({ where: { name: 'root' } })
    expect(root?.value).toBe(winner.pubkey)

    // The loser's transaction rolled back whole: it is not an admin.
    const admins = await prisma.user.findMany({
      where: { id: { in: callers.map(c => c.id) }, role: 'ADMIN' },
      select: { id: true }
    })
    expect(admins).toEqual([{ id: winner.id }])
  })
})
