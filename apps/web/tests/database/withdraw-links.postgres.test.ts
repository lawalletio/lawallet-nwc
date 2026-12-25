import { createHmac, randomBytes, randomUUID } from 'node:crypto'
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
import { NextRequest } from 'next/server'
import { PrismaClient, type WithdrawLink } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { signedInvoice } from '@/tests/helpers/bolt11'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const LISTENER_SECRET = 'listener-shared-secret-0123456789abcdef!'

describe.skipIf(!runDatabaseTests)(
  'single-use withdraw link claims against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let claimWithdrawLink: typeof import('@/lib/withdraw-links/claim').claimWithdrawLink
    let reclaimWithdrawLink: typeof import('@/lib/withdraw-links/manage').reclaimWithdrawLink
    let RECONCILE_AFTER_MS: number
    let reconcileDueWithdrawLinks: typeof import('@/lib/withdraw-links/reconcile').reconcileDueWithdrawLinks
    const lookupPayment = vi.fn()
    let lifecycle: typeof import('@/lib/withdraw-links/lifecycle')
    let webhook: typeof import('@/app/api/webhooks/nwc/route').POST
    const reportError = vi.fn()
    const userId = `withdraw-link-user-${randomUUID()}`
    const walletId = `withdraw-link-wallet-${randomUUID()}`
    const cardId = `withdraw-link-card-${randomUUID()}`
    const designId = `withdraw-link-design-${randomUUID()}`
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
      wallet: { id: walletId, type: 'NWC', status: 'ACTIVE' },
      driver: { payInvoice, lookupPayment },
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
          walletId,
          amountSats: 1000,
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenHash: randomBytes(32).toString('hex'),
          tokenEnc: 'sealed'
        }
      })
    }

    /**
     * Only the app clock is faked: the next gate really commits, then its reply
     * reaches the request a reconcile delay after the claim's stamp.
     */
    function gateRepliesTooLate() {
      vi.useFakeTimers({ toFake: ['Date'] })
      const gate = prisma.$transaction.bind(prisma) as (
        ...args: unknown[]
      ) => Promise<unknown>
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(((
        ...args: unknown[]
      ) =>
        gate(...args).then(won => {
          vi.setSystemTime(Date.now() + RECONCILE_AFTER_MS)
          return won
        })) as never)
    }

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/logger', () => ({
        logger: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn()
        },
        withRequestLogging: (handler: unknown) => handler
      }))
      vi.doMock('@/lib/observability/report', () => ({ reportError }))
      vi.doMock('@/lib/events/event-bus', () => ({
        eventBus: { emit: vi.fn() }
      }))
      vi.doMock('@/lib/activity-log', () => ({
        logActivity: { fireAndForget: vi.fn() },
        ActivityEvent: new Proxy({}, { get: (_, key) => key })
      }))
      vi.doMock('next/server', async importActual => ({
        ...(await importActual<typeof import('next/server')>()),
        after: vi.fn()
      }))
      vi.doMock('@/lib/listener-config', () => ({
        getListenerConfig: vi.fn(async () => ({
          enabled: true,
          url: null,
          secret: LISTENER_SECRET,
          requestTimeoutMs: 10_000
        }))
      }))
      vi.doMock('@/lib/withdraw-links/source-wallet', () => ({
        loadSourceWallet
      }))
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))
      ;({ reclaimWithdrawLink } = await import('@/lib/withdraw-links/manage'))
      ;({ reconcileDueWithdrawLinks, RECONCILE_AFTER_MS } =
        await import('@/lib/withdraw-links/reconcile'))
      lifecycle = await import('@/lib/withdraw-links/lifecycle')
      ;({ POST: webhook } = await import('@/app/api/webhooks/nwc/route'))
      await prisma.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
      await prisma.remoteWallet.create({
        data: { id: walletId, userId, name: 'w', type: 'NWC', config: {} }
      })
      await prisma.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://example.test/card.png',
          description: 'Withdraw link test'
        }
      })
      await prisma.card.create({ data: { id: cardId, designId } })
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.withdrawLink.deleteMany({ where: { userId } })
      await prisma.card.deleteMany({ where: { id: cardId } })
      await prisma.cardDesign.deleteMany({ where: { id: designId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    beforeEach(() => {
      payInvoice.mockClear()
      lookupPayment.mockReset()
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
      gateRepliesTooLate()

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

    it('waits for the wallet before it takes the link, as an account that moves does', async () => {
      const link = await newLink()
      let claiming!: Promise<unknown>
      await prisma.$transaction(
        async tx => {
          await tx.remoteWallet.update({
            where: { id: walletId },
            data: { name: 'moving' }
          })
          claiming = claimWithdrawLink(link, invoice())
          await vi.waitFor(async () => expect(await waiting()).toBe(1))
          // A claim that already held the link would deadlock with this.
          await tx.withdrawLink.update({
            where: { id: link.id },
            data: { description: 'moving' }
          })
        },
        { timeout: 10_000 }
      )
      await expect(claiming).resolves.toBe('PAID')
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
            walletId,
            amountSats: 1000,
            expiresAt: minutes(60),
            tokenHash: randomBytes(32).toString('hex'),
            tokenEnc: 'sealed',
            status: 'PENDING',
            attempt: 1,
            paymentHash: inv?.paymentHash ?? randomBytes(32).toString('hex'),
            bolt11: inv?.bolt11,
            claimedAt: minutes(-25 * 60),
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
        lastError: 'WALLET_REPORTS_FAILED'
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

    it('leaves nothing behind when a late proof fails halfway, so the next delivery raises it', async () => {
      const link = await newLink()
      const first = await claimInFlight(link.id)
      await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
      await claimInFlight(link.id)
      vi.mocked(reportError).mockClear()

      // The ledger write goes through and the link's fails, inside a real
      // transaction.
      const real = prisma.$transaction.bind(prisma)
      const spy = vi.spyOn(prisma, '$transaction')
      spy.mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
        real(async tx => {
          let recorded = false
          return fn({
            $queryRaw: tx.$queryRaw.bind(tx),
            withdrawLinkAttempt: {
              findFirst: tx.withdrawLinkAttempt.findFirst,
              updateMany: async (args: never) => {
                recorded = true
                return tx.withdrawLinkAttempt.updateMany(args)
              }
            },
            withdrawLink: {
              findUnique: tx.withdrawLink.findUnique,
              updateMany: async (args: never) => {
                if (recorded) throw new Error('connection lost')
                return tx.withdrawLink.updateMany(args)
              }
            }
          })
        })) as never)
      const proof = { preimage: first.inv.preimage }
      await expect(lifecycle.markPaid(first.claim, proof)).rejects.toThrow(
        'connection lost'
      )
      spy.mockRestore()

      expect(
        await prisma.withdrawLinkAttempt.findUniqueOrThrow({
          where: { paymentHash: first.inv.paymentHash }
        })
      ).toMatchObject({ preimage: null })
      expect(reportError).not.toHaveBeenCalled()

      await lifecycle.markPaid(first.claim, proof)
      expect(reportError).toHaveBeenCalledWith(
        'withdraw_link.paid_after_reclaim',
        'withdraw-link'
      )
    })

    /** How many statements are waiting for a lock right now. */
    async function waiting() {
      const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
      return Number(n)
    }

    it('settles a link whose second claim is released while the first proof lands', async () => {
      const link = await newLink()
      const first = await claimInFlight(link.id)
      await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
      const second = await claimInFlight(link.id)

      // Hold the link's row until the release is waiting for it, and only
      // then let the proof in: the release started before the proof existed.
      let release!: Promise<boolean>
      let proof!: Promise<boolean>
      await prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE id = ${link.id} FOR UPDATE`
          release = lifecycle.releaseClaim(second.claim, 'PAYMENT_FAILED')
          await vi.waitFor(async () => expect(await waiting()).toBe(1))
          proof = lifecycle.markPaid(first.claim, {
            preimage: first.inv.preimage
          })
          // It waits too, or (without the lock) is done already.
          await Promise.race([
            proof,
            vi.waitFor(async () => expect(await waiting()).toBe(2))
          ])
        },
        { timeout: 10_000 }
      )
      await Promise.all([release, proof])

      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({
        status: 'PAID',
        paymentHash: first.inv.paymentHash,
        preimage: first.inv.preimage
      })
    })

    it('settles a link when the proof lands while its second claim is being released', async () => {
      const link = await newLink()
      const first = await claimInFlight(link.id)
      await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
      await claimInFlight(link.id)

      // The release has looked for a proof, found none and written the link,
      // but not committed yet.
      let proof!: Promise<boolean>
      await prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE id = ${link.id} FOR UPDATE`
          await tx.withdrawLink.update({
            where: { id: link.id },
            data: { status: 'ACTIVE', paymentHash: null, bolt11: null }
          })
          proof = lifecycle.markPaid(first.claim, {
            preimage: first.inv.preimage
          })
          // It waits, or (without the lock) misses the release and is done.
          await Promise.race([
            proof,
            vi.waitFor(async () => expect(await waiting()).toBe(1))
          ])
        },
        { timeout: 10_000 }
      )
      await proof

      expect(
        await prisma.withdrawLink.findUniqueOrThrow({ where: { id: link.id } })
      ).toMatchObject({ status: 'PAID', paymentHash: first.inv.paymentHash })
    })

    describe('one invoice, sent by a link and tried by a card of its wallet', () => {
      let counter = 0
      /** The card's own attempt at the invoice, which did not say it was paid. */
      const cardTries = (
        inv: ReturnType<typeof signedInvoice>,
        data: { status: 'UNKNOWN' | 'REJECTED'; errorCode?: string }
      ) =>
        prisma.cardPaymentAttempt.create({
          data: {
            requestId: randomUUID(),
            cardId,
            counter: ++counter,
            walletId,
            paymentHash: inv.paymentHash,
            bolt11: inv.bolt11,
            amountMsats: BigInt(1_000_000),
            transport: 'DIRECT',
            ...data
          }
        })

      /** The listener reporting, through the route, that the invoice was paid. */
      async function deliverProof(inv: ReturnType<typeof signedInvoice>) {
        const body = JSON.stringify({
          type: 'payment_sent',
          eventKey: `event-${inv.paymentHash}`,
          walletId,
          receivedAt: Date.now(),
          payment: {
            paymentHash: inv.paymentHash,
            preimage: inv.preimage,
            amountMsats: 1_000_000,
            feesPaidMsats: 0,
            settledAt: Math.floor(Date.now() / 1000),
            transaction: { amount: 1_000_000 }
          }
        })
        const timestamp = String(Date.now())
        const signature = createHmac('sha256', LISTENER_SECRET)
          .update(`${timestamp}.${body}`)
          .digest('hex')
        const response = await webhook(
          new NextRequest('http://localhost:3000/api/webhooks/nwc', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-lawallet-timestamp': timestamp,
              'x-lawallet-signature': `sha256=${signature}`
            },
            body
          })
        )
        return response.status
      }

      const rows = async (linkId: string, attemptId: string) => ({
        link: await prisma.withdrawLink.findUniqueOrThrow({
          where: { id: linkId }
        }),
        card: await prisma.cardPaymentAttempt.findUniqueOrThrow({
          where: { id: attemptId }
        })
      })

      it.each([
        { status: 'UNKNOWN' as const },
        { status: 'REJECTED' as const, errorCode: 'LOOKUP_REJECTED' }
      ])(
        'settles both when the link had sent it, and never pays the link again ($status)',
        async attempt => {
          const link = await newLink()
          const { claim, inv } = await claimInFlight(link.id)
          const tried = await cardTries(inv, attempt)
          await lifecycle.releaseClaim(claim, 'PAYMENT_FAILED')

          // The card is settled, then the link's write fails: not lost.
          vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
            new Error('connection lost')
          )
          expect(await deliverProof(inv)).toBe(500)
          expect(await rows(link.id, tried.id)).toMatchObject({
            card: { status: 'SUCCEEDED' },
            link: { status: 'ACTIVE' }
          })
          vi.mocked(prisma.$transaction).mockRestore()

          expect(await deliverProof(inv)).toBe(200)
          const settled = await rows(link.id, tried.id)
          expect(settled).toMatchObject({
            card: { status: 'SUCCEEDED', preimage: inv.preimage },
            link: { status: 'PAID', paymentHash: inv.paymentHash }
          })
          await expect(
            claimWithdrawLink(settled.link, invoice())
          ).rejects.toMatchObject({ reason: 'ALREADY_CLAIMED' })
          expect(payInvoice).not.toHaveBeenCalled()
        }
      )

      it('settles only the card when the wallet had refused the link before sending', async () => {
        const link = await newLink()
        const { claim, inv } = await claimInFlight(link.id)
        await lifecycle.releaseClaim(claim, 'INSUFFICIENT_BALANCE')
        const tried = await cardTries(inv, { status: 'UNKNOWN' })

        expect(await deliverProof(inv)).toBe(200)

        const settled = await rows(link.id, tried.id)
        expect(settled).toMatchObject({
          card: { status: 'SUCCEEDED' },
          link: { status: 'ACTIVE', paymentHash: null }
        })
        // The link still has its money to give.
        await expect(claimWithdrawLink(settled.link, invoice())).resolves.toBe(
          'PAID'
        )
      })

      it('settles only the card when the server had refused the link before sending', async () => {
        const link = await newLink()
        const inv = signedInvoice()
        gateRepliesTooLate()
        await expect(claimWithdrawLink(link, inv.bolt11)).rejects.toMatchObject(
          { reason: 'UNAVAILABLE' }
        )
        vi.useRealTimers()
        const tried = await cardTries(inv, { status: 'UNKNOWN' })

        expect(await deliverProof(inv)).toBe(200)
        expect(await rows(link.id, tried.id)).toMatchObject({
          card: { status: 'SUCCEEDED' },
          link: { status: 'ACTIVE', paymentHash: null }
        })
      })

      it('goes by how this claim ended, not a later one', async () => {
        const link = await newLink()
        const first = await claimInFlight(link.id)
        await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
        const second = await claimInFlight(link.id)
        await lifecycle.releaseClaim(second.claim, 'INSUFFICIENT_BALANCE')
        const tried = await cardTries(first.inv, { status: 'UNKNOWN' })

        expect(await deliverProof(first.inv)).toBe(200)
        expect(await rows(link.id, tried.id)).toMatchObject({
          card: { status: 'SUCCEEDED' },
          link: { status: 'PAID', paymentHash: first.inv.paymentHash }
        })
      })
    })

    it.each(['proof', 'claim'] as const)(
      'a second claim and the first proof at once, the %s ahead: never paid again in silence',
      async ahead => {
        const link = await newLink()
        const first = await claimInFlight(link.id)
        await lifecycle.releaseClaim(first.claim, 'PAYMENT_FAILED')
        const free = await prisma.withdrawLink.findUniqueOrThrow({
          where: { id: link.id }
        })
        vi.mocked(reportError).mockClear()

        const start = {
          proof: () =>
            lifecycle.markPaid(first.claim, { preimage: first.inv.preimage }),
          claim: () =>
            claimWithdrawLink(free, invoice()).catch(
              (err: { reason: string }) => err.reason
            )
        }
        const order =
          ahead === 'proof'
            ? (['proof', 'claim'] as const)
            : (['claim', 'proof'] as const)
        const running: Promise<unknown>[] = []
        await prisma.$transaction(
          async tx => {
            await tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE id = ${link.id} FOR UPDATE`
            for (const [i, who] of order.entries()) {
              running.push(start[who]())
              await vi.waitFor(async () => expect(await waiting()).toBe(i + 1))
            }
          },
          { timeout: 10_000 }
        )
        const results = await Promise.all(running)

        const row = await prisma.withdrawLink.findUniqueOrThrow({
          where: { id: link.id },
          include: { attempts: true }
        })
        expect(row.status).toBe('PAID')
        // Either way the first payment is on record.
        expect(
          row.attempts.find(a => a.paymentHash === first.inv.paymentHash)
        ).toMatchObject({ preimage: first.inv.preimage })
        if (ahead === 'proof') {
          expect(results).toEqual([true, 'ALREADY_CLAIMED'])
          expect(row.paymentHash).toBe(first.inv.paymentHash)
          expect(payInvoice).not.toHaveBeenCalled()
          expect(reportError).not.toHaveBeenCalled()
        } else {
          expect(payInvoice).toHaveBeenCalledOnce()
          expect(reportError).toHaveBeenCalledWith(
            'withdraw_link.paid_after_reclaim',
            'withdraw-link'
          )
        }
      }
    )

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
