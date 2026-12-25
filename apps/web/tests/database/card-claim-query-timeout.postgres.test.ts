import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import {
  TransactionTimeoutError,
  wrapTransactionError
} from '@/lib/prisma-transaction'
import type {
  ClaimCardPaymentAttemptInput,
  ClaimCardPaymentAttemptResult
} from '@/lib/card-payments/attempts'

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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe.skipIf(!runDatabaseTests)(
  'a card claim the client stops waiting for',
  () => {
    /** The app's own client and pool options, with a short query timeout. */
    let db: PrismaClient
    /** A second pool: it holds the row lock and sees only what committed. */
    let check: PrismaClient
    let claimCardPaymentAttempt: (
      input: ClaimCardPaymentAttemptInput
    ) => Promise<ClaimCardPaymentAttemptResult>
    const suffix = randomUUID()
    const designId = `card-claim-timeout-design-${suffix}`
    const cardId = `card-claim-timeout-card-${suffix}`
    const ntag424Cid = randomUUID().replaceAll('-', '').slice(0, 14)

    beforeAll(async () => {
      const { createClient, poolConfig } = await import('@/lib/prisma')
      db = createClient({
        ...poolConfig(),
        connectionString: databaseUrl!,
        max: 1,
        query_timeout: 1_000
      })
      check = createPrismaClient(databaseUrl!)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma: db }))
      ;({ claimCardPaymentAttempt } =
        await import('@/lib/card-payments/attempts'))

      await check.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://example.test/card.png',
          description: 'Claim timeout test'
        }
      })
      await check.ntag424.create({
        data: {
          cid: ntag424Cid,
          k0: '00'.repeat(16),
          k1: '11'.repeat(16),
          k2: '22'.repeat(16),
          k3: '33'.repeat(16),
          k4: '44'.repeat(16),
          ctr: 0
        }
      })
      await check.card.create({ data: { id: cardId, designId, ntag424Cid } })
      await check.user.create({
        data: {
          id: `user-${suffix}`,
          pubkey: (randomUUID() + randomUUID()).replaceAll('-', ''),
          remoteWallets: {
            create: {
              id: `wallet-${suffix}`,
              name: 'Test',
              type: 'NWC',
              config: {}
            }
          }
        }
      })
    })

    afterAll(async () => {
      await check.cardPaymentAttempt.deleteMany({ where: { cardId } })
      await check.card.deleteMany({ where: { id: cardId } })
      await check.ntag424.deleteMany({ where: { cid: ntag424Cid } })
      await check.cardDesign.deleteMany({ where: { id: designId } })
      await check.user.deleteMany({ where: { id: `user-${suffix}` } })
      await Promise.all([db.$disconnect(), check.$disconnect()])
      vi.doUnmock('@/lib/prisma')
    })

    it('commits nothing, so the same tap can be claimed again', async () => {
      const input: ClaimCardPaymentAttemptInput = {
        cardId,
        ntag424Cid,
        counter: 1,
        walletId: `wallet-${suffix}`,
        paymentHash: 'a'.repeat(64),
        bolt11: `lnbc-claim-timeout-${suffix}`,
        amountMsats: 1_000,
        transport: 'LISTENER'
      }

      // Another transaction holds the card's row lock until the claim has
      // given up, however slow the runner is.
      let locked!: () => void
      let unlock!: () => void
      const isLocked = new Promise<void>(resolve => (locked = resolve))
      const unlocked = new Promise<void>(resolve => (unlock = resolve))
      const holder = check.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 FROM "Card" WHERE "id" = ${cardId} FOR UPDATE`
          locked()
          await unlocked
        },
        { timeout: 60_000 }
      )
      await isLocked

      const error = await claimCardPaymentAttempt(input).catch(
        (err: unknown) => err
      )
      expect(wrapTransactionError(error)).toBeInstanceOf(
        TransactionTimeoutError
      )

      // The server still has the statement, queued on the lock well past the
      // client's wait. Release the lock and give it time to finish.
      await sleep(2_000)
      unlock()
      await holder
      await sleep(2_000)

      expect({
        attempts: await check.cardPaymentAttempt.findMany({
          where: { cardId },
          select: { counter: true, status: true }
        }),
        ctr: (
          await check.ntag424.findUniqueOrThrow({ where: { cid: ntag424Cid } })
        ).ctr
      }).toEqual({ attempts: [], ctr: 0 })

      await expect(claimCardPaymentAttempt(input)).resolves.toMatchObject({
        outcome: 'CREATED'
      })
    }, 60_000)
  }
)
