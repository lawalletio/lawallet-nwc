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
import { PrismaClient, type WithdrawLink } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { signedInvoice } from '@/tests/helpers/bolt11'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

describe.skipIf(!runDatabaseTests)(
  'single-use withdraw link claims against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let claimWithdrawLink: typeof import('@/lib/withdraw-links/claim').claimWithdrawLink
    let reclaimWithdrawLink: typeof import('@/lib/withdraw-links/manage').reclaimWithdrawLink
    let RECONCILE_AFTER_MS: number
    const userId = `withdraw-link-user-${randomUUID()}`
    // The wallet answers slowly, so every racer reaches the gate while the
    // first payment is still in flight.
    const payInvoice = vi.fn(
      async (_config: unknown, input: { bolt11: string }) => {
        await new Promise(r => setTimeout(r, 50))
        return { preimage: preimages.get(input.bolt11)! }
      }
    )
    const preimages = new Map<string, string>()
    const loadSourceWallet = vi.fn(async () => ({
      wallet: { id: 'source-wallet', type: 'NWC', status: 'ACTIVE' },
      driver: { payInvoice, lookupPayment: vi.fn() },
      config: {}
    }))

    function invoice() {
      const inv = signedInvoice()
      preimages.set(inv.bolt11, inv.preimage)
      return inv.bolt11
    }

    async function newLink(): Promise<WithdrawLink> {
      return prisma.withdrawLink.create({
        data: {
          id: randomUUID(),
          userId,
          walletId: 'source-wallet',
          amountSats: 1000,
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenHash: randomBytes(32).toString('hex'),
          tokenEnc: 'sealed'
        }
      })
    }

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/logger', () => ({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
      }))
      vi.doMock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
      vi.doMock('@/lib/events/event-bus', () => ({
        eventBus: { emit: vi.fn() }
      }))
      vi.doMock('@/lib/activity-log', () => ({
        logActivity: { fireAndForget: vi.fn() },
        ActivityEvent: new Proxy({}, { get: (_, key) => key })
      }))
      vi.doMock('@/lib/withdraw-links/source-wallet', () => ({
        loadSourceWallet
      }))
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))
      ;({ reclaimWithdrawLink } = await import('@/lib/withdraw-links/manage'))
      ;({ RECONCILE_AFTER_MS } = await import('@/lib/withdraw-links/reconcile'))
      await prisma.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.withdrawLink.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    beforeEach(() => {
      payInvoice.mockClear()
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it('pays exactly one of ten concurrent claims with different invoices', async () => {
      const link = await newLink()
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => claimWithdrawLink(link, invoice()))
      )

      expect(results.filter(r => r.status === 'fulfilled')).toEqual([
        { status: 'fulfilled', value: 'PAID' }
      ])
      expect(
        results.every(
          r =>
            r.status === 'fulfilled' ||
            (r.reason as { reason?: string }).reason === 'ALREADY_CLAIMED'
        )
      ).toBe(true)
      expect(payInvoice).toHaveBeenCalledTimes(1)
      const row = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: link.id }
      })
      expect(row).toMatchObject({ status: 'PAID', attempt: 1 })
      // The winner's gate wrote the one ledger row, with the app's clock.
      const ledger = await prisma.withdrawLinkAttempt.findMany({
        where: { linkId: link.id }
      })
      expect(ledger).toEqual([
        expect.objectContaining({
          paymentHash: row.paymentHash,
          attempt: 1,
          createdAt: row.claimedAt
        })
      ])
      expect(Math.abs(row.claimedAt!.getTime() - Date.now())).toBeLessThan(
        60_000
      )
    })

    it('pays once when the same invoice is retried concurrently', async () => {
      const link = await newLink()
      const bolt11 = invoice()
      const results = await Promise.all(
        Array.from({ length: 5 }, () => claimWithdrawLink(link, bolt11))
      )

      // The winner settles PAID; retries answer from the row (in flight or paid).
      expect(results).toContain('PAID')
      expect(results.every(r => r === 'PAID' || r === 'PENDING')).toBe(true)
      expect(payInvoice).toHaveBeenCalledTimes(1)
    })

    it('refuses a hash another link already tried and rolls its gate back', async () => {
      const first = await newLink()
      const second = await newLink()
      const bolt11 = invoice()
      await expect(claimWithdrawLink(first, bolt11)).resolves.toBe('PAID')

      await expect(claimWithdrawLink(second, bolt11)).rejects.toMatchObject({
        reason: 'INVOICE_ALREADY_USED'
      })
      const row = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: second.id }
      })
      expect(row).toMatchObject({
        status: 'ACTIVE',
        attempt: 0,
        paymentHash: null
      })
      expect(payInvoice).toHaveBeenCalledTimes(1)
    })

    it('pays one invoice once when two links race for it', async () => {
      for (let i = 0; i < 5; i++) {
        payInvoice.mockClear()
        const links = [await newLink(), await newLink()]
        const bolt11 = invoice()
        const results = await Promise.allSettled(
          links.map(link => claimWithdrawLink(link, bolt11))
        )

        expect(results.filter(r => r.status === 'fulfilled')).toEqual([
          { status: 'fulfilled', value: 'PAID' }
        ])
        const loser = links[results.findIndex(r => r.status === 'rejected')]
        expect(
          (results.find(r => r.status === 'rejected') as PromiseRejectedResult)
            .reason
        ).toMatchObject({ reason: 'INVOICE_ALREADY_USED' })
        // The refused link's gate left nothing behind: it can be claimed.
        expect(
          await prisma.withdrawLink.findUniqueOrThrow({
            where: { id: loser.id }
          })
        ).toMatchObject({ status: 'ACTIVE', attempt: 0, paymentHash: null })
        expect(
          await prisma.withdrawLinkAttempt.count({
            where: { linkId: loser.id }
          })
        ).toBe(0)
        expect(payInvoice).toHaveBeenCalledTimes(1)
      }
    })

    it('releases a claim whose gate reply came too late, without paying', async () => {
      const link = await newLink()
      const refused = signedInvoice()
      // Only the app clock is faked: the statement really commits, then its
      // reply reaches the request a reconcile delay after the claim's stamp.
      vi.useFakeTimers({ toFake: ['Date'] })
      const gate = prisma.$queryRaw.bind(prisma) as (
        ...args: unknown[]
      ) => Promise<unknown>
      vi.spyOn(prisma, '$queryRaw').mockImplementationOnce(((
        ...args: unknown[]
      ) =>
        gate(...args).then(rows => {
          vi.setSystemTime(Date.now() + RECONCILE_AFTER_MS)
          return rows
        })) as never)

      await expect(
        claimWithdrawLink(link, refused.bolt11)
      ).rejects.toMatchObject({ reason: 'UNAVAILABLE' })
      vi.useRealTimers()

      expect(payInvoice).not.toHaveBeenCalled()
      const released = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: link.id }
      })
      expect(released).toMatchObject({
        status: 'ACTIVE',
        attempt: 1,
        paymentHash: null,
        bolt11: null,
        claimedAt: null,
        nextReconcileAt: null,
        lastError: 'GATE_TIMEOUT'
      })
      // The refused hash stays in the ledger, so that invoice is spent.
      expect(
        await prisma.withdrawLinkAttempt.findMany({
          where: { linkId: link.id }
        })
      ).toEqual([
        expect.objectContaining({
          paymentHash: refused.paymentHash,
          attempt: 1
        })
      ])
      await expect(
        claimWithdrawLink(released, refused.bolt11)
      ).rejects.toMatchObject({ reason: 'INVOICE_ALREADY_USED' })
      expect(payInvoice).not.toHaveBeenCalled()

      // A new invoice claims the link as a new attempt.
      await expect(claimWithdrawLink(released, invoice())).resolves.toBe('PAID')
      expect(payInvoice).toHaveBeenCalledTimes(1)
      expect(payInvoice).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ requestId: `${link.id}:2` })
      )
      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({ status: 'PAID', attempt: 2, lastError: null })
    })

    it('refuses at the gate a link that expired after it was read', async () => {
      const link = await newLink()
      // The link is unexpired when read and when checked; it expires while
      // the paying wallet is looked up, so only the statement can refuse it.
      vi.useFakeTimers({ toFake: ['Date'] })
      const source = await loadSourceWallet()
      loadSourceWallet.mockImplementationOnce(async () => {
        vi.setSystemTime(link.expiresAt)
        return source
      })

      await expect(claimWithdrawLink(link, invoice())).rejects.toMatchObject({
        reason: 'EXPIRED'
      })
      vi.useRealTimers()

      expect(payInvoice).not.toHaveBeenCalled()
      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({ status: 'ACTIVE', attempt: 0, paymentHash: null })
      expect(
        await prisma.withdrawLinkAttempt.count({ where: { linkId: link.id } })
      ).toBe(0)
    })

    it('lets either a reclaim or a claim win, never both', async () => {
      for (let i = 0; i < 5; i++) {
        const link = await newLink()
        const [claim, reclaim] = await Promise.allSettled([
          claimWithdrawLink(link, invoice()),
          reclaimWithdrawLink(link.id, userId)
        ])
        const row = await prisma.withdrawLink.findUniqueOrThrow({
          where: { id: link.id }
        })
        if (claim.status === 'fulfilled') {
          expect(reclaim.status).toBe('rejected')
          expect(row.status).toBe('PAID')
        } else {
          expect(reclaim.status).toBe('fulfilled')
          expect(row.status).toBe('REVOKED')
        }
      }
      expect(payInvoice.mock.calls.length).toBeLessThanOrEqual(5)
    })
  }
)
