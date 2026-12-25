import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import {
  TransactionTimeoutError,
  wrapTransactionError
} from '@/lib/prisma-transaction'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

vi.mock('@/lib/logger', () => {
  const log = {
    isLevelEnabled: () => false,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
  return { logger: log, createLogger: () => log }
})

const user = () => ({
  id: randomUUID(),
  pubkey: randomUUID().replace(/-/g, '').repeat(2)
})

describe.skipIf(!runDatabaseTests)(
  'a statement that times out inside a transaction',
  () => {
    /** The app's own client and pool options, on one connection. */
    let db: PrismaClient
    /** A second connection: it sees only what was committed. */
    let check: PrismaClient
    const abandoned = user()
    const next = user()
    const later = user()

    beforeAll(async () => {
      const { createClient, poolConfig } = await import('@/lib/prisma')
      db = createClient({
        ...poolConfig(),
        connectionString: databaseUrl!,
        max: 1,
        query_timeout: 1_000
      })
      check = createPrismaClient(databaseUrl!)
    })

    afterAll(async () => {
      await check.user.deleteMany({
        where: { id: { in: [abandoned.id, next.id, later.id] } }
      })
      await Promise.all([db.$disconnect(), check.$disconnect()])
    })

    it('does not hand its open transaction to the next query', async () => {
      let backend = 0
      const error = await db
        .$transaction(async tx => {
          await tx.user.create({ data: abandoned })
          const [{ pid }] = await tx.$queryRaw<
            [{ pid: number }]
          >`SELECT pg_backend_pid() AS pid`
          backend = pid
          // Outlives the client's wait, and the ROLLBACK queued behind it.
          await tx.$queryRaw`SELECT pg_sleep(4)`
        })
        .catch((err: unknown) => err)
      expect(wrapTransactionError(error)).toBeInstanceOf(
        TransactionTimeoutError
      )

      // Let the statement finish on the server: a connection that was kept is
      // now idle inside the transaction nobody rolled back.
      await new Promise(resolve => setTimeout(resolve, 4_500))

      // The connection was closed, not put back: its backend is gone.
      expect(backend).toBeGreaterThan(0)
      expect(
        await check.$queryRaw`
          SELECT pid FROM pg_stat_activity
          WHERE pid = CAST(${backend} AS INTEGER)
        `
      ).toEqual([])

      // A write that reports success is committed, not parked in that
      // transaction until the connection closes.
      await db.user.create({ data: next })
      expect(
        await check.user.findUnique({ where: { id: next.id } })
      ).not.toBeNull()

      // And the next COMMIT on the pool commits its own work only.
      await db.$transaction(async tx => {
        await tx.user.create({ data: later })
      })
      expect(
        await check.user.findUnique({ where: { id: abandoned.id } })
      ).toBeNull()
      expect(
        await check.user.findUnique({ where: { id: later.id } })
      ).not.toBeNull()
    }, 30_000)
  }
)
