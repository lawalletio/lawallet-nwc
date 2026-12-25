import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import {
  TransactionTimeoutError,
  wrapTransactionError
} from '@/lib/prisma-transaction'
import { signedInvoice } from '@/tests/helpers/bolt11'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const payInvoice = vi.hoisted(() => vi.fn())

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
vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
vi.mock('@/lib/activity-log', () => ({
  logActivity: { fireAndForget: vi.fn() },
  ActivityEvent: new Proxy({}, { get: (_, key) => key })
}))
vi.mock('@/lib/withdraw-links/source-wallet', () => ({
  loadSourceWallet: async () => ({
    wallet: { id: 'source-wallet', type: 'NWC', status: 'ACTIVE' },
    driver: { payInvoice, lookupPayment: vi.fn() },
    config: {}
  })
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe.skipIf(!runDatabaseTests)(
  'a withdraw link claim the client stops waiting for',
  () => {
    /** The app's own client and pool options, with a short query timeout. */
    let db: PrismaClient
    /** A second pool: it holds the row lock and sees only what committed. */
    let check: PrismaClient
    let claimWithdrawLink: (typeof import('@/lib/withdraw-links/claim'))['claimWithdrawLink']
    const userId = `withdraw-timeout-user-${randomUUID()}`
    const linkId = randomUUID()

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
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))

      await check.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
      await check.withdrawLink.create({
        data: {
          id: linkId,
          userId,
          walletId: 'source-wallet',
          amountSats: 1000,
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenHash: randomBytes(32).toString('hex'),
          tokenEnc: 'sealed'
        }
      })
    })

    afterAll(async () => {
      await check.withdrawLink.deleteMany({ where: { userId } })
      await check.user.deleteMany({ where: { id: userId } })
      await Promise.all([db.$disconnect(), check.$disconnect()])
      vi.doUnmock('@/lib/prisma')
    })

    it('commits nothing, so the link can be claimed with the same invoice', async () => {
      const inv = signedInvoice()
      const read = () =>
        check.withdrawLink.findUniqueOrThrow({
          where: { id: linkId },
          include: { attempts: true }
        })
      const { attempts: _, ...link } = await read()

      // Another transaction holds the link's row lock until the claim has
      // given up, however slow the runner is.
      let locked!: () => void
      let unlock!: () => void
      const isLocked = new Promise<void>(resolve => (locked = resolve))
      const unlocked = new Promise<void>(resolve => (unlock = resolve))
      const holder = check.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE "id" = ${linkId} FOR UPDATE`
          locked()
          await unlocked
        },
        { timeout: 60_000 }
      )
      await isLocked

      const error = await claimWithdrawLink(link, inv.bolt11).catch(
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

      expect(await read()).toMatchObject({
        status: 'ACTIVE',
        attempt: 0,
        paymentHash: null,
        attempts: []
      })
      expect(payInvoice).not.toHaveBeenCalled()

      payInvoice.mockResolvedValue({ preimage: inv.preimage })
      await expect(claimWithdrawLink(link, inv.bolt11)).resolves.toBe('PAID')
      expect(payInvoice).toHaveBeenCalledOnce()
    }, 60_000)
  }
)
