import { randomBytes, randomUUID } from 'node:crypto'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import type { Prisma, PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import {
  TransactionTimeoutError,
  wrapTransactionError
} from '@/lib/prisma-transaction'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { createImpatientClient } from '@/tests/helpers/impatient-client'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const payInvoice = vi.hoisted(() => vi.fn())
const walletId = `withdraw-timeout-wallet-${randomUUID()}`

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
    wallet: { id: walletId, type: 'NWC', status: 'ACTIVE' },
    driver: { payInvoice, lookupPayment: vi.fn() },
    config: {}
  })
}))

type Tx = Prisma.TransactionClient
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe.skipIf(!runDatabaseTests)(
  'a withdraw link claim the client stops waiting for',
  () => {
    /** The app's own client and pool options, with a short query timeout. */
    let db: PrismaClient
    let bePatient: () => void
    /** A second pool: it holds the row lock and sees only what committed. */
    let check: PrismaClient
    let claimWithdrawLink: (typeof import('@/lib/withdraw-links/claim'))['claimWithdrawLink']
    const userId = `withdraw-timeout-user-${randomUUID()}`

    beforeAll(async () => {
      check = createPrismaClient(databaseUrl!)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({
        get prisma() {
          return db
        }
      }))
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))

      await check.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
      await check.remoteWallet.create({
        data: { id: walletId, userId, name: 'w', type: 'NWC', config: {} }
      })
    })

    afterAll(async () => {
      await check.withdrawLink.deleteMany({ where: { userId } })
      await check.user.deleteMany({ where: { id: userId } })
      await check.$disconnect()
      vi.doUnmock('@/lib/prisma')
    })

    beforeEach(async () => {
      ;({ db, bePatient } = await createImpatientClient(databaseUrl!))
    })
    afterEach(() => db.$disconnect())

    it.each([
      [
        'link',
        (tx: Tx, id: string) =>
          tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE "id" = ${id} FOR UPDATE`
      ],
      [
        'wallet',
        (tx: Tx) =>
          tx.$queryRaw`SELECT 1 FROM "RemoteWallet" WHERE "id" = ${walletId} FOR UPDATE`
      ]
    ])(
      'commits nothing while it waits for the %s, so the link can be claimed with the same invoice',
      async (_what, lock) => {
        payInvoice.mockReset()
        const inv = signedInvoice()
        const { id: linkId } = await check.withdrawLink.create({
          data: {
            userId,
            walletId,
            amountSats: 1000,
            expiresAt: new Date(Date.now() + 3_600_000),
            tokenHash: randomBytes(32).toString('hex'),
            tokenEnc: 'sealed'
          }
        })
        const read = () =>
          check.withdrawLink.findUniqueOrThrow({
            where: { id: linkId },
            include: { attempts: true }
          })
        const { attempts: _, ...link } = await read()

        // Another transaction holds that row's lock until the claim has
        // given up, however slow the runner is.
        let locked!: () => void
        let unlock!: () => void
        const isLocked = new Promise<void>(resolve => (locked = resolve))
        const unlocked = new Promise<void>(resolve => (unlock = resolve))
        const holder = check.$transaction(
          async tx => {
            await lock(tx, linkId)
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
        bePatient()
        await expect(claimWithdrawLink(link, inv.bolt11)).resolves.toBe('PAID')
        expect(payInvoice).toHaveBeenCalledOnce()
      },
      60_000
    )
  }
)
