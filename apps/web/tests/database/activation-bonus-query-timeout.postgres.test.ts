import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'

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
vi.mock('@/lib/wallet/drivers', () => ({
  driverForWallet: () => ({
    driver: { makeInvoice: async () => ({ bolt11: 'lnbc21' }), payInvoice },
    config: {}
  })
}))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe.skipIf(!runDatabaseTests)(
  'an activation bonus claim the client stops waiting for',
  () => {
    /** The app's own client and pool options, with a short query timeout. */
    let db: PrismaClient
    /** A second pool: it holds the row lock and sees only what committed. */
    let check: PrismaClient
    let deliverReservedSatsBonus: (typeof import('@/lib/wallet/card-activation-onboarding'))['deliverReservedSatsBonus']
    const suffix = randomUUID()
    const designId = `bonus-timeout-design-${suffix}`
    const cardId = `bonus-timeout-card-${suffix}`
    const userId = `bonus-timeout-user-${suffix}`
    const userWalletId = `bonus-timeout-wallet-${suffix}`
    const treasuryId = `bonus-timeout-treasury-${suffix}`

    beforeAll(async () => {
      const { createClient, poolConfig } = await import('@/lib/prisma')
      db = createClient({
        ...poolConfig(),
        connectionString: databaseUrl!,
        query_timeout: 1_000
      })
      check = createPrismaClient(databaseUrl!)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma: db }))
      ;({ deliverReservedSatsBonus } =
        await import('@/lib/wallet/card-activation-onboarding'))

      await check.user.create({
        data: { id: userId, pubkey: suffix.replaceAll('-', '').repeat(2) }
      })
      await check.remoteWallet.createMany({
        data: [userWalletId, treasuryId].map(id => ({
          id,
          userId,
          name: id,
          type: 'NWC' as const,
          config: {}
        }))
      })
      await check.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://example.test/card.png',
          description: 'Bonus timeout test'
        }
      })
      await check.card.create({ data: { id: cardId, designId } })
      await check.cardActivationBonus.create({
        data: {
          cardId,
          userId,
          kind: 'SATS',
          amountSats: 21,
          sourceWalletId: treasuryId
        }
      })
    })

    afterAll(async () => {
      // Deleting the card and the user cascades to the bonus and the wallets.
      await check.card.deleteMany({ where: { id: cardId } })
      await check.cardDesign.deleteMany({ where: { id: designId } })
      await check.user.deleteMany({ where: { id: userId } })
      await Promise.all([db.$disconnect(), check.$disconnect()])
      vi.doUnmock('@/lib/prisma')
    })

    it('leaves the bonus reserved, and the next activation pays it once', async () => {
      payInvoice.mockResolvedValue({ preimage: 'ff', feesPaidSats: 0 })
      const deliver = () => deliverReservedSatsBonus({ cardId, userWalletId })
      const status = async () =>
        (
          await check.cardActivationBonus.findUniqueOrThrow({
            where: { cardId_kind: { cardId, kind: 'SATS' } }
          })
        ).status

      // Another transaction holds the bonus row until the claim has given up.
      let locked!: () => void
      let unlock!: () => void
      const isLocked = new Promise<void>(resolve => (locked = resolve))
      const unlocked = new Promise<void>(resolve => (unlock = resolve))
      const holder = check.$transaction(
        async tx => {
          await tx.$queryRaw`
            SELECT 1 FROM "CardActivationBonus"
             WHERE "cardId" = ${cardId} FOR UPDATE
          `
          locked()
          await unlocked
        },
        { timeout: 60_000 }
      )
      await isLocked

      await expect(deliver()).resolves.toEqual({
        granted: false,
        amountSats: 21
      })

      // The server may still have the statement queued on the lock. Release it
      // and give it time to finish.
      unlock()
      await holder
      await sleep(2_000)
      expect(await status()).toBe('RESERVED')
      expect(payInvoice).not.toHaveBeenCalled()

      await expect(deliver()).resolves.toEqual({
        granted: true,
        amountSats: 21
      })
      await expect(deliver()).resolves.toEqual({ granted: false })
      expect(payInvoice).toHaveBeenCalledOnce()
      expect(await status()).toBe('REDEEMED')
    }, 60_000)
  }
)
