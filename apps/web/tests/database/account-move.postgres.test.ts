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
import {
  type Prisma,
  PrismaClient,
  type WithdrawLinkStatus
} from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { configMock, loggerMock } from '@/tests/helpers/module-mocks'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

/**
 * The unit tests can only assert `where` clauses. These merge and recover real
 * accounts, so the cascade on User delete and the unique constraints apply.
 */
describe.skipIf(!runDatabaseTests)(
  'moving an account against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let mergeAccounts: typeof import('@/lib/account/merge').mergeAccounts
    let recoverAccountViaCard: typeof import('@/lib/account/recover').recoverAccountViaCard
    let createWithdrawLink: typeof import('@/lib/withdraw-links/manage').createWithdrawLink
    let claimWithdrawLink: typeof import('@/lib/withdraw-links/claim').claimWithdrawLink
    let reconcileWithdrawLink: typeof import('@/lib/withdraw-links/reconcile').reconcileWithdrawLink
    const payInvoice = vi.fn()
    const lookupPayment = vi.fn()
    const s = randomUUID().slice(0, 8)
    const users: string[] = []
    const polls = [`move-poll-both-${s}`, `move-poll-one-${s}`]
    const designId = `move-design-${s}`
    let from: Awaited<ReturnType<typeof newAccount>>
    let to: Awaited<ReturnType<typeof newAccount>>

    async function newAccount() {
      const id = `move-${randomUUID()}`
      const pubkey = randomBytes(32).toString('hex')
      users.push(id)
      await prisma.user.create({
        data: {
          id,
          pubkey,
          nostrIdentities: { create: { pubkey, isPrimary: true } }
        }
      })
      return { id, pubkey }
    }

    /** One link per state on `userId`; PENDING and PAID carry their attempt. */
    async function newLinks(userId: string, walletId: string) {
      const ids = {} as Record<WithdrawLinkStatus, string>
      for (const status of ['ACTIVE', 'PENDING', 'PAID', 'REVOKED'] as const) {
        const claimed = status === 'PENDING' || status === 'PAID'
        const paymentHash = claimed ? randomBytes(32).toString('hex') : null
        const link = await prisma.withdrawLink.create({
          data: {
            userId,
            walletId,
            amountSats: 1000,
            expiresAt: new Date(Date.now() + 3_600_000),
            tokenHash: randomBytes(32).toString('hex'),
            tokenEnc: 'sealed',
            status,
            paymentHash,
            attempt: claimed ? 1 : 0,
            ...(paymentHash
              ? { attempts: { create: { paymentHash, attempt: 1 } } }
              : {})
          }
        })
        ids[status] = link.id
      }
      return ids
    }

    const answer = (pollId: string, userId: string, choice: string) =>
      prisma.pollResponse.create({
        data: { pollId, userId, choices: [choice] }
      })

    const linkRow = (id: string) =>
      prisma.withdrawLink.findUnique({
        where: { id },
        select: {
          userId: true,
          status: true,
          revokedAt: true,
          _count: { select: { attempts: true } }
        }
      })

    const answers = async (userId: string) =>
      (
        await prisma.pollResponse.findMany({
          where: { userId, pollId: { in: polls } },
          orderBy: { pollId: 'asc' }
        })
      ).map(r => [r.pollId, r.choices])

    const merge = () =>
      mergeAccounts({
        survivorId: to.id,
        absorbedId: from.id,
        mainPubkey: to.pubkey
      })

    async function recover() {
      const cardId = `move-card-${randomUUID()}`
      const token = randomBytes(16).toString('hex')
      await prisma.card.create({
        data: { id: cardId, designId, userId: from.id }
      })
      await prisma.cardActivationToken.create({
        data: {
          id: token,
          cardId,
          purpose: 'RECOVER',
          qrPayload: `https://x.test/${token}`,
          recoverFromUserId: from.id,
          expiresAt: new Date(Date.now() + 600_000)
        }
      })
      return recoverAccountViaCard({
        tokenId: token,
        claimerId: to.id,
        confirmMerge: true
      })
    }

    /** A claim whose wallet has not answered yet. */
    async function claimInFlight() {
      const wallet = await newWallet()
      const { ACTIVE } = await newLinks(from.id, wallet)
      const invoice = signedInvoice()
      let settle!: (r: { preimage: string }) => void
      let reject!: (e: unknown) => void
      payInvoice.mockImplementationOnce(
        () =>
          new Promise((res, rej) => {
            settle = res
            reject = rej
          })
      )
      const link = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: ACTIVE }
      })
      const claim = claimWithdrawLink(link, invoice.bolt11)
      await vi.waitFor(() => expect(payInvoice).toHaveBeenCalledTimes(1))
      return {
        id: ACTIVE,
        claim,
        settle: () => settle({ preimage: invoice.preimage }),
        reject: (e: unknown) => reject(e)
      }
    }

    async function newWallet() {
      const wallet = await prisma.remoteWallet.create({
        data: { userId: from.id, name: 'w', type: 'LND', config: {} }
      })
      return wallet.id
    }

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/config', () => configMock())
      vi.doMock('@/lib/logger', () => loggerMock())
      vi.doMock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
      vi.doMock('@/lib/events/event-bus', () => ({
        eventBus: { emit: vi.fn() }
      }))
      vi.doMock('@/lib/activity-log', () => ({
        logActivity: { fireAndForget: vi.fn() },
        ActivityEvent: new Proxy({}, { get: (_, key) => key })
      }))
      vi.doMock('@/lib/wallet/drivers', async importOriginal => ({
        ...(await importOriginal<typeof import('@/lib/wallet/drivers')>()),
        driverForWallet: () => ({
          driver: { payInvoice, lookupPayment },
          config: {}
        })
      }))
      ;({ mergeAccounts } = await import('@/lib/account/merge'))
      ;({ recoverAccountViaCard } = await import('@/lib/account/recover'))
      ;({ createWithdrawLink } = await import('@/lib/withdraw-links/manage'))
      ;({ claimWithdrawLink } = await import('@/lib/withdraw-links/claim'))
      ;({ reconcileWithdrawLink } =
        await import('@/lib/withdraw-links/reconcile'))
      await prisma.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://x.test/c.png',
          description: 'd'
        }
      })
      for (const id of polls) {
        await prisma.poll.create({
          data: { id, slug: id, title: id, type: 'SINGLE_CHOICE', options: [] }
        })
      }
    })

    beforeEach(async () => {
      payInvoice.mockReset()
      lookupPayment.mockReset()
      from = await newAccount()
      to = await newAccount()
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.accountRecovery.deleteMany({
        where: { fromUserId: { in: users } }
      })
      await prisma.card.deleteMany({ where: { designId } })
      await prisma.cardDesign.deleteMany({ where: { id: designId } })
      await prisma.poll.deleteMany({ where: { id: { in: polls } } })
      await prisma.user.deleteMany({ where: { id: { in: users } } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    it('merge keeps every link, with its state and attempts, under the survivor', async () => {
      const links = await newLinks(from.id, await newWallet())

      await merge()

      const base = { userId: to.id, revokedAt: null }
      expect(await linkRow(links.ACTIVE)).toEqual({
        ...base,
        status: 'ACTIVE',
        _count: { attempts: 0 }
      })
      expect(await linkRow(links.PENDING)).toEqual({
        ...base,
        status: 'PENDING',
        _count: { attempts: 1 }
      })
      expect(await linkRow(links.PAID)).toEqual({
        ...base,
        status: 'PAID',
        _count: { attempts: 1 }
      })
      expect(await linkRow(links.REVOKED)).toEqual({
        ...base,
        status: 'REVOKED',
        _count: { attempts: 0 }
      })
    })

    it('merge leaves an active link claimable', async () => {
      const { ACTIVE } = await newLinks(from.id, await newWallet())
      const invoice = signedInvoice()
      payInvoice.mockResolvedValue({ preimage: invoice.preimage })

      await merge()

      const link = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: ACTIVE }
      })
      await expect(claimWithdrawLink(link, invoice.bolt11)).resolves.toBe(
        'PAID'
      )
    })

    it('merge moves poll answers and keeps the survivor’s where both answered', async () => {
      const [both, one] = polls
      await answer(both, from.id, 'theirs')
      await answer(one, from.id, 'theirs')
      await answer(both, to.id, 'mine')

      await merge()

      expect(await answers(to.id)).toEqual([
        [both, ['mine']],
        [one, ['theirs']]
      ])
    })

    it('recovery revokes the active links and moves the rest as they are', async () => {
      const links = await newLinks(from.id, await newWallet())
      const mine = await newLinks(to.id, 'claimer-wallet')

      await recover()

      expect(await linkRow(links.ACTIVE)).toEqual({
        userId: to.id,
        status: 'REVOKED',
        revokedAt: expect.any(Date),
        _count: { attempts: 0 }
      })
      expect(await linkRow(links.PENDING)).toEqual({
        userId: to.id,
        status: 'PENDING',
        revokedAt: expect.any(Date),
        _count: { attempts: 1 }
      })
      expect(await linkRow(links.PAID)).toMatchObject({
        userId: to.id,
        status: 'PAID',
        revokedAt: null
      })
      // The claimer's own links are not the old key's.
      expect(await linkRow(mine.ACTIVE)).toMatchObject({
        userId: to.id,
        status: 'ACTIVE'
      })
    })

    it('recovery moves poll answers and keeps the claimer’s where both answered', async () => {
      const [both, one] = polls
      await answer(both, from.id, 'theirs')
      await answer(one, from.id, 'theirs')
      await answer(both, to.id, 'mine')

      await recover()

      expect(await answers(to.id)).toEqual([
        [both, ['mine']],
        [one, ['theirs']]
      ])
    })

    it.each([
      ['merge', merge, null],
      ['recovery', recover, expect.any(Date)]
    ])(
      'a payment in flight during a %s is recorded on the moved link',
      async (_name, move, revokedAt) => {
        const flight = await claimInFlight()

        await move()
        flight.settle()

        await expect(flight.claim).resolves.toBe('PAID')
        expect(await linkRow(flight.id)).toEqual({
          userId: to.id,
          status: 'PAID',
          revokedAt,
          _count: { attempts: 1 }
        })
      }
    )

    it('a claim released after a recovery leaves the link closed', async () => {
      const flight = await claimInFlight()

      await recover()
      const { PaymentRejectedError } =
        await import('@/lib/wallet/drivers/errors')
      flight.reject(
        new PaymentRejectedError('no funds', { code: 'INSUFFICIENT_BALANCE' })
      )

      await expect(flight.claim).rejects.toMatchObject({
        reason: 'UNAVAILABLE'
      })
      expect(await linkRow(flight.id)).toMatchObject({
        userId: to.id,
        status: 'ACTIVE',
        revokedAt: expect.any(Date)
      })
      const released = await prisma.withdrawLink.findUniqueOrThrow({
        where: { id: flight.id }
      })
      await expect(
        claimWithdrawLink(released, signedInvoice().bolt11)
      ).rejects.toMatchObject({ reason: 'REVOKED' })
      // The gate itself refuses it too, for a caller that read the row before.
      await expect(
        claimWithdrawLink(
          { ...released, revokedAt: null },
          signedInvoice().bolt11
        )
      ).rejects.toMatchObject({ reason: 'REVOKED' })
      expect(payInvoice).toHaveBeenCalledTimes(1)
    })

    it('a link whose wallet has another owner takes no claim, and one in flight still settles', async () => {
      const wallet = await newWallet()
      const { ACTIVE, PENDING } = await newLinks(from.id, wallet)
      const invoice = signedInvoice()
      await prisma.withdrawLink.update({
        where: { id: PENDING },
        data: { paymentHash: invoice.paymentHash }
      })
      await prisma.remoteWallet.update({
        where: { id: wallet },
        data: { userId: to.id }
      })
      const row = (id: string) =>
        prisma.withdrawLink.findUniqueOrThrow({ where: { id } })

      await expect(
        claimWithdrawLink(await row(ACTIVE), signedInvoice().bolt11)
      ).rejects.toMatchObject({ reason: 'UNAVAILABLE' })
      expect(payInvoice).not.toHaveBeenCalled()
      expect(await linkRow(ACTIVE)).toMatchObject({
        status: 'ACTIVE',
        _count: { attempts: 0 }
      })

      lookupPayment.mockResolvedValue({
        state: 'settled',
        preimage: invoice.preimage
      })
      await expect(
        reconcileWithdrawLink(await row(PENDING))
      ).resolves.toMatchObject({ status: 'PAID' })
    })

    it('recovery moves the payments of connected apps, not the apps', async () => {
      const client = await prisma.oAuthClient.create({
        data: { name: `move-${s}`, redirectUris: [] }
      })
      const grant = await prisma.oAuthGrant.create({
        data: {
          clientId: client.id,
          userId: from.id,
          resource: 'https://x.test/api/mcp',
          payments: {
            create: {
              userId: from.id,
              walletId: await newWallet(),
              paymentHash: randomBytes(32).toString('hex'),
              bolt11: 'lnbc1',
              amountSats: 1
            }
          }
        }
      })

      await recover()

      const after = await prisma.oAuthGrant.findUniqueOrThrow({
        where: { id: grant.id },
        include: { payments: true }
      })
      await prisma.oAuthClient.delete({ where: { id: client.id } })
      expect(after.userId).toBe(from.id)
      expect(after.revokedAt).toEqual(expect.any(Date))
      expect(after.payments.map(p => p.userId)).toEqual([to.id])
    })

    describe('a link created while the account moves', () => {
      /** Runs `during` while `hold`'s transaction is open, then commits it. */
      async function overlap<T>(
        hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
        during: () => Promise<T>
      ): Promise<PromiseSettledResult<T>> {
        let running!: Promise<PromiseSettledResult<T>[]>
        await prisma.$transaction(async tx => {
          await hold(tx)
          running = Promise.allSettled([during()])
          await new Promise(r => setTimeout(r, 300))
        })
        return (await running)[0]
      }

      const create = (remoteWalletId: string) =>
        createWithdrawLink(
          from.id,
          {
            remoteWalletId,
            amountSats: 1000,
            description: undefined,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString()
          },
          'https://x.test'
        )

      it('is refused once its wallet has moved', async () => {
        const id = await newWallet()

        const created = await overlap(
          tx =>
            tx.remoteWallet.update({ where: { id }, data: { userId: to.id } }),
          () => create(id)
        )

        expect(created.status).toBe('rejected')
        expect(
          await prisma.withdrawLink.count({ where: { walletId: id } })
        ).toBe(0)
      })

      it('is revoked by a recovery that waited for it', async () => {
        const walletId = await newWallet()

        const recovered = await overlap(async tx => {
          await tx.$queryRaw`SELECT "id" FROM "RemoteWallet" WHERE "id" = ${walletId} FOR SHARE`
          await tx.withdrawLink.create({
            data: {
              userId: from.id,
              walletId,
              amountSats: 1000,
              expiresAt: new Date(Date.now() + 3_600_000),
              tokenHash: randomBytes(32).toString('hex'),
              tokenEnc: 'sealed'
            }
          })
        }, recover)

        expect(recovered.status).toBe('fulfilled')
        expect(
          await prisma.withdrawLink.findMany({
            where: { walletId },
            select: { userId: true, status: true }
          })
        ).toEqual([{ userId: to.id, status: 'REVOKED' }])
      })
    })

    it('invoice intents of moved addresses follow the account', async () => {
      const intent = await prisma.proxyInvoiceIntent.create({
        data: {
          username: `move${s}`,
          userId: from.id,
          destination: 'x@x.test',
          feeBps: 0,
          grossAmountMsats: BigInt(1000),
          serviceFeeMsats: BigInt(0),
          destinationAmountMsats: BigInt(1000),
          expiresAt: new Date(Date.now() + 600_000)
        }
      })

      await recover()

      await expect(
        prisma.proxyInvoiceIntent.delete({ where: { id: intent.id } })
      ).resolves.toMatchObject({ userId: to.id })
    })
  }
)
