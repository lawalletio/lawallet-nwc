import { randomBytes, randomUUID } from 'node:crypto'
import {
  afterAll,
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
    let reconcileDueWithdrawLinks: typeof import('@/lib/withdraw-links/reconcile').reconcileDueWithdrawLinks
    const lookupPayment = vi.fn()
    let lifecycle: typeof import('@/lib/withdraw-links/lifecycle')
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
        loadSourceWallet: vi.fn(async () => ({
          wallet: { id: 'source-wallet', type: 'NWC', status: 'ACTIVE' },
          driver: { payInvoice, lookupPayment },
          config: {}
        }))
      }))
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))
      ;({ reclaimWithdrawLink } = await import('@/lib/withdraw-links/manage'))
      ;({ reconcileDueWithdrawLinks } =
        await import('@/lib/withdraw-links/reconcile'))
      lifecycle = await import('@/lib/withdraw-links/lifecycle')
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
      lookupPayment.mockReset()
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

    it('sweeps due PENDING claims, least recently checked first, and no others', async () => {
      const minutes = (n: number) => new Date(Date.now() + n * 60_000)
      const pending = (
        nextReconcileAt: Date | null,
        inv?: { paymentHash: string; bolt11: string }
      ) =>
        prisma.withdrawLink.create({
          data: {
            id: randomUUID(),
            userId,
            walletId: 'source-wallet',
            amountSats: 1000,
            expiresAt: minutes(60),
            tokenHash: randomBytes(32).toString('hex'),
            tokenEnc: 'sealed',
            status: 'PENDING',
            attempt: 1,
            paymentHash: inv?.paymentHash ?? randomBytes(32).toString('hex'),
            bolt11: inv?.bolt11,
            nextReconcileAt
          }
        })
      // One more due claim than a sweep takes. The most recently checked of
      // them is the one that has to wait for the next sweep.
      const neverChecked = await pending(null)
      // Both are reported failed: one invoice is long dead, one still payable.
      const dead = signedInvoice({ ageSeconds: 2 * 3600 })
      const live = signedInvoice()
      const due = await Promise.all(
        Array.from({ length: 19 }, (_, i) =>
          pending(minutes(-60 + i), [dead, live][i])
        )
      )
      const checkedLast = await pending(minutes(-1))
      const notDueYet = await pending(minutes(10))
      const idle = await newLink()
      lookupPayment.mockImplementation(
        async (_config: unknown, input: { paymentHash: string }) =>
          [dead.paymentHash, live.paymentHash].includes(input.paymentHash)
            ? { state: 'failed' }
            : { state: 'pending' }
      )

      await expect(reconcileDueWithdrawLinks()).resolves.toBe(20)

      const looked = lookupPayment.mock.calls.map(([, input]) =>
        String(input.paymentHash)
      )
      expect([...looked].sort()).toEqual(
        [neverChecked, ...due].map(l => l.paymentHash!).sort()
      )
      expect(looked).not.toContain(checkedLast.paymentHash)
      expect(looked).not.toContain(notDueYet.paymentHash)
      // A failure is believed once the invoice is dead; the rest stay
      // PENDING, pushed forward.
      const rows = await prisma.withdrawLink.findMany({
        where: { id: { in: [due[0].id, due[1].id, idle.id] } }
      })
      const byId = new Map(rows.map(r => [r.id, r]))
      expect(byId.get(due[0].id)).toMatchObject({
        status: 'ACTIVE',
        paymentHash: null
      })
      expect(byId.get(due[1].id)).toMatchObject({
        status: 'PENDING',
        paymentHash: live.paymentHash,
        lastError: 'FAILED_UNTIL_INVOICE_EXPIRES'
      })
      expect(byId.get(due[1].id)!.nextReconcileAt!.getTime()).toBeGreaterThan(
        Date.now()
      )
      expect(byId.get(idle.id)!.status).toBe('ACTIVE')
      expect(payInvoice).not.toHaveBeenCalled()

      // The claim left out is first in line next time.
      lookupPayment.mockClear()
      await reconcileDueWithdrawLinks()
      expect(
        lookupPayment.mock.calls.map(([, input]) => input.paymentHash)
      ).toEqual([checkedLast.paymentHash])
    })

    /** Puts a claim in flight the way the gate does: row + ledger entry. */
    async function claimInFlight(linkId: string) {
      const inv = signedInvoice()
      const row = await prisma.withdrawLink.update({
        where: { id: linkId },
        data: {
          status: 'PENDING',
          attempt: { increment: 1 },
          paymentHash: inv.paymentHash,
          bolt11: inv.bolt11,
          claimedAt: new Date()
        }
      })
      await prisma.withdrawLinkAttempt.create({
        data: {
          paymentHash: inv.paymentHash,
          linkId,
          attempt: row.attempt
        }
      })
      return { claim: row, inv }
    }

    it('settles a released claim when its proof arrives late', async () => {
      const link = await newLink()
      const { claim, inv } = await claimInFlight(link.id)
      expect(await lifecycle.releaseClaim(claim, 'PAYMENT_FAILED')).toBe(true)

      // Delivered twice, at once: one settles, neither throws.
      const settled = await Promise.all([
        lifecycle.markPaid(claim, { preimage: inv.preimage }),
        lifecycle.markPaid(claim, { preimage: inv.preimage })
      ])
      expect(settled.filter(Boolean)).toHaveLength(1)

      const row = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: link.id },
        include: { attempts: true }
      })
      expect(row).toMatchObject({
        status: 'PAID',
        paymentHash: inv.paymentHash,
        preimage: inv.preimage
      })
      expect(row.attempts).toMatchObject([{ preimage: inv.preimage }])
    })

    it('never frees a link again once an earlier claim is known to be paid', async () => {
      const link = await newLink()
      const first = await claimInFlight(link.id)
      await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
      const second = await claimInFlight(link.id)

      // Proof for the first claim while the second is in flight: recorded,
      // and the second claim is left alone.
      expect(
        await lifecycle.markPaid(first.claim, { preimage: first.inv.preimage })
      ).toBe(false)
      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({
        status: 'PENDING',
        paymentHash: second.inv.paymentHash
      })

      // The second payment provably failed: paid once, by the first claim.
      // Even with the row briefly ACTIVE, the gate refuses the link.
      await prisma.withdrawLink.update({
        where: { id: link.id },
        data: { status: 'ACTIVE', paymentHash: null }
      })
      await expect(
        claimWithdrawLink(
          await prisma.withdrawLink.findUniqueOrThrow({
            where: { id: link.id }
          }),
          invoice()
        )
      ).rejects.toMatchObject({ reason: 'ALREADY_CLAIMED' })
      expect(payInvoice).not.toHaveBeenCalled()
      await prisma.withdrawLink.update({
        where: { id: link.id },
        data: {
          status: 'PENDING',
          paymentHash: second.inv.paymentHash
        }
      })

      expect(await lifecycle.releaseClaim(second.claim, 'PAYMENT_FAILED')).toBe(
        false
      )
      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({
        status: 'PAID',
        paymentHash: first.inv.paymentHash,
        preimage: first.inv.preimage
      })
    })
  }
)
