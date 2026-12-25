import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import type {
  ClaimCardPaymentAttemptInput,
  ClaimCardPaymentAttemptResult
} from '@/lib/card-payments/attempts'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

describe.skipIf(!runDatabaseTests)(
  'atomic card payment claims against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let claimCardPaymentAttempt: (
      input: ClaimCardPaymentAttemptInput
    ) => Promise<ClaimCardPaymentAttemptResult>
    const logged = vi.fn()
    const suffix = randomUUID()
    const designId = `card-payment-design-${suffix}`
    const cardId = `card-payment-card-${suffix}`
    const ntag424Cid = randomUUID().replaceAll('-', '').slice(0, 14)

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/activity-log', () => ({
        ActivityEvent: {},
        logActivity: { fireAndForget: logged }
      }))
      ;({ claimCardPaymentAttempt } =
        await import('@/lib/card-payments/attempts'))

      await prisma.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://example.test/card.png',
          description: 'Concurrency test'
        }
      })
      await prisma.ntag424.create({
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
      await prisma.card.create({
        data: { id: cardId, designId, ntag424Cid }
      })
      await prisma.user.create({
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
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.cardPaymentAttempt.deleteMany({ where: { cardId } })
      await prisma.card.deleteMany({ where: { id: cardId } })
      await prisma.ntag424.deleteMany({ where: { cid: ntag424Cid } })
      await prisma.cardDesign.deleteMany({ where: { id: designId } })
      await prisma.user.deleteMany({ where: { id: `user-${suffix}` } })
      await prisma.$disconnect()
      vi.doUnmock('@/lib/prisma')
      vi.doUnmock('@/lib/activity-log')
    })

    const input = (
      counter: number,
      paymentByte: string
    ): ClaimCardPaymentAttemptInput => ({
      cardId,
      ntag424Cid,
      counter,
      walletId: `wallet-${suffix}`,
      paymentHash: paymentByte.repeat(64),
      bolt11: `lnbc-postgres-${paymentByte}-${counter}`,
      amountMsats: 1_000,
      transport: 'DIRECT'
    })

    it('single-flights two simultaneous copies of the same callback', async () => {
      const [first, second] = await Promise.all([
        claimCardPaymentAttempt(input(1, 'a')),
        claimCardPaymentAttempt(input(1, 'a'))
      ])

      expect([first.outcome, second.outcome].sort()).toEqual([
        'CREATED',
        'EXISTING'
      ])
      expect(await prisma.cardPaymentAttempt.count({ where: { cardId } })).toBe(
        1
      )
      const ntag = await prisma.ntag424.findUniqueOrThrow({
        where: { cid: ntag424Cid }
      })
      expect(ntag.ctr).toBe(1)
      expect(
        (await prisma.card.findUniqueOrThrow({ where: { id: cardId } }))
          .lastUsedAt
      ).not.toBeNull()
    })

    it('never regresses the counter or creates two unresolved attempts', async () => {
      await prisma.cardPaymentAttempt.updateMany({
        where: { cardId },
        data: { status: 'REJECTED', resolvedAt: new Date() }
      })

      const [counterTwo, counterThree] = await Promise.all([
        claimCardPaymentAttempt(input(2, 'b')),
        claimCardPaymentAttempt(input(3, 'c'))
      ])
      const created = [counterTwo, counterThree].find(
        result => result.outcome === 'CREATED'
      )
      expect(created?.outcome).toBe('CREATED')
      expect(
        await prisma.cardPaymentAttempt.count({
          where: { cardId, status: { in: ['PENDING', 'UNKNOWN'] } }
        })
      ).toBe(1)

      const storedAfterRace = await prisma.ntag424.findUniqueOrThrow({
        where: { cid: ntag424Cid }
      })
      expect(storedAfterRace.ctr).toBe(
        created?.outcome === 'CREATED' ? created.attempt.counter : 0
      )

      await prisma.cardPaymentAttempt.updateMany({
        where: { cardId, status: { in: ['PENDING', 'UNKNOWN'] } },
        data: { status: 'REJECTED', resolvedAt: new Date() }
      })
      await expect(
        claimCardPaymentAttempt(input(4, 'd'))
      ).resolves.toMatchObject({ outcome: 'CREATED' })
      expect(
        (
          await prisma.ntag424.findUniqueOrThrow({
            where: { cid: ntag424Cid }
          })
        ).ctr
      ).toBe(4)
    })

    it('settles a rejected attempt on proof of payment, once', async () => {
      const { settleFromPaymentSent, findAttempt } =
        await import('@/app/api/webhooks/nwc/payment-sent/card-payment')
      const preimage = 'ab'.repeat(32)
      const paymentHash = createHash('sha256')
        .update(Buffer.from(preimage, 'hex'))
        .digest('hex')
      await prisma.cardPaymentAttempt.updateMany({
        where: { cardId },
        data: { status: 'REJECTED', resolvedAt: new Date() }
      })
      const claim = await claimCardPaymentAttempt({
        ...input(5, 'e'),
        paymentHash,
        transport: 'LISTENER'
      })
      if (claim.outcome !== 'CREATED') throw new Error(claim.outcome)
      await prisma.cardPaymentAttempt.update({
        where: { id: claim.attempt.id },
        data: { status: 'REJECTED', errorCode: 'PAYMENT_FAILED' }
      })
      const event = {
        type: 'payment_sent',
        walletId: claim.attempt.walletId,
        payment: { paymentHash, preimage, feesPaidMsats: 1_500 }
      } as Parameters<typeof findAttempt>[0]
      const deliver = async () =>
        settleFromPaymentSent(event, (await findAttempt(event))!)
      const row = () =>
        prisma.cardPaymentAttempt.findUniqueOrThrow({
          where: { id: claim.attempt.id }
        })

      // Both deliveries read the row while it is still REJECTED, then settle.
      const reads = await Promise.all([findAttempt(event), findAttempt(event)])
      expect(reads.map(read => read?.status)).toEqual(['REJECTED', 'REJECTED'])
      await Promise.all(reads.map(read => settleFromPaymentSent(event, read!)))
      const raised = logged.mock.calls.filter(
        ([entry]) => entry.metadata.rejectedAs === 'PAYMENT_FAILED'
      )
      expect(raised).toHaveLength(1)
      const settled = await row()
      expect(settled).toMatchObject({
        status: 'SUCCEEDED',
        preimage,
        feesPaidMsats: 1_500,
        errorCode: 'PAYMENT_FAILED'
      })

      await deliver()
      expect(await row()).toEqual(settled)
    })

    it('keeps the wallet-error marker, and stores proof with an oversized fee', async () => {
      const {
        markCardPaymentUnknown,
        rejectCardPaymentAttempt,
        succeedCardPaymentAttempt
      } = await import('@/lib/card-payments/lifecycle')
      const preimage = 'cd'.repeat(32)
      const claim = await claimCardPaymentAttempt({
        ...input(6, 'f'),
        paymentHash: createHash('sha256')
          .update(Buffer.from(preimage, 'hex'))
          .digest('hex')
      })
      if (claim.outcome !== 'CREATED') throw new Error(claim.outcome)
      const mark = (code: string) =>
        markCardPaymentUnknown(claim.attempt.id, code, 'DIRECT')

      // From no code at all, from another code, and never away from it.
      expect(await mark('PAYMENT_OUTCOME_UNKNOWN')).toBe(true)
      expect(await mark('WALLET_ERROR_UNPROVEN')).toBe(true)
      expect(await mark('LISTENER_PAYMENT_PENDING')).toBe(false)
      expect(
        await rejectCardPaymentAttempt(
          claim.attempt.id,
          'NOT_STARTED',
          'DIRECT'
        )
      ).toBe(false)
      expect(
        await prisma.cardPaymentAttempt.findUniqueOrThrow({
          where: { id: claim.attempt.id }
        })
      ).toMatchObject({ status: 'UNKNOWN', errorCode: 'WALLET_ERROR_UNPROVEN' })

      expect(
        await succeedCardPaymentAttempt(
          claim.attempt,
          { preimage, feesPaidSats: 0, feesPaidMsats: 3_000_000_000 },
          'DIRECT'
        )
      ).toBe(true)
    })
  }
)
