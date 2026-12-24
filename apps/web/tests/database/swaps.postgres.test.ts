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
import type { Swap } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { signedInvoice } from '@/tests/helpers/bolt11'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

/**
 * A provider takes seconds to answer. These tests hold its answer, let another
 * request change the order, and then let the older answer in: the order must
 * never end up closed as unpaid once its payment was proven.
 */
describe.skipIf(!runDatabaseTests)(
  'swap orders changed while the provider is being asked, against PostgreSQL',
  () => {
    let prisma: ReturnType<typeof createPrismaClient>
    let swaps: typeof import('@/lib/integrations/swaps')
    const userId = `swap-user-${randomUUID()}`
    const invoice = signedInvoice({ sats: 10_100 })
    const status = vi.fn()
    const watchUsdtDeposit = vi.fn()
    /** Runs once the provider answered, right before the order is locked. */
    let beforeLock: (() => Promise<unknown>) | undefined

    const newOrder = (data: Partial<Swap> = {}) =>
      prisma.swap.create({
        data: {
          userId,
          provider: 'wapu',
          externalId: randomUUID(),
          destination: 'mi.alias.mp',
          amountArs: 20_000,
          amountSats: 10_100,
          bolt11: invoice.bolt11,
          expiresAt: new Date(Date.now() + 3_600_000),
          // Old enough for a refresh not to be throttled.
          updatedAt: new Date(Date.now() - 60_000),
          ...(data as object)
        }
      })
    const stored = (id: string) =>
      prisma.swap.findUniqueOrThrow({ where: { id } })
    /** `/paid`: reads the order as it is now, then records the proof. */
    const prove = async (id: string) =>
      swaps.markSwapPaid(await stored(id), invoice.preimage)

    /** The provider answers `answer`, but only after `meanwhile` is done. */
    const answersAfter = (
      meanwhile: () => Promise<unknown>,
      answer = { status: 'PENDING', providerStatus: 'Awaiting transfer' }
    ) =>
      status.mockImplementationOnce(async () => {
        await meanwhile()
        return answer
      })

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      const hooked = prisma.$extends({
        query: {
          async $queryRaw({ args, query }) {
            await beforeLock?.()
            return query(args)
          }
        }
      })
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma: hooked }))
      vi.doMock('@/lib/logger', async () =>
        (await import('@/tests/helpers/module-mocks')).loggerMock()
      )
      vi.doMock('@/lib/events/event-bus', () => ({
        eventBus: { emit: vi.fn() }
      }))
      vi.doMock('@/lib/activity-log', () => ({
        ActivityEvent: {},
        logActivity: { fireAndForget: vi.fn() }
      }))
      vi.doMock('@/lib/integrations/server', () => ({
        getIntegrationConfig: vi.fn(async () => ({
          enabled: true,
          configured: true,
          values: { wapu_api_key: 'k' }
        }))
      }))
      vi.doMock('@/lib/integrations/wapu', () => ({
        wapuProvider: () => ({ status }),
        quoteUsdt: vi.fn()
      }))
      vi.doMock('@/lib/integrations/usdt-chain', async original => ({
        ...(await original<typeof import('@/lib/integrations/usdt-chain')>()),
        watchUsdtDeposit
      }))
      swaps = await import('@/lib/integrations/swaps')
      await prisma.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.swap.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    beforeEach(() => {
      status.mockReset()
      watchUsdtDeposit.mockReset()
      beforeLock = undefined
    })

    it('refuses the cancel and keeps the proof when the order is paid while the provider is asked', async () => {
      const order = await newOrder()
      answersAfter(() => prove(order.id))

      await expect(swaps.cancelSwap(order)).rejects.toMatchObject({
        statusCode: 409
      })
      expect(await stored(order.id)).toMatchObject({
        status: 'PENDING',
        paidAt: expect.any(Date)
      })
    })

    it('refuses the cancel when the order is paid between its last check and its write', async () => {
      const order = await newOrder()
      status.mockResolvedValue({
        status: 'PENDING',
        providerStatus: 'Awaiting transfer'
      })
      beforeLock = () => prove(order.id)

      await expect(swaps.cancelSwap(order)).rejects.toMatchObject({
        statusCode: 409
      })
      expect(await stored(order.id)).toMatchObject({
        status: 'PENDING',
        paidAt: expect.any(Date)
      })
    })

    it('reopens the order when the proof was read against the order as it was before the cancel', async () => {
      const order = await newOrder()
      status.mockResolvedValue({
        status: 'PENDING',
        providerStatus: 'Awaiting transfer'
      })
      await swaps.cancelSwap(order)

      const paid = await swaps.markSwapPaid(order, invoice.preimage)

      expect(paid).toMatchObject({
        status: 'PENDING',
        paidAt: expect.any(Date)
      })
    })

    it('leaves a canceled order canceled when an older refresh finishes after it', async () => {
      const order = await newOrder()
      answersAfter(() =>
        prisma.swap.update({
          where: { id: order.id },
          data: { status: 'CANCELED' }
        })
      )

      const refreshed = await swaps.refreshSwap(order)

      expect(refreshed.status).toBe('CANCELED')
      expect((await stored(order.id)).status).toBe('CANCELED')
    })

    it.each([
      {
        name: 'the provider calls it expired',
        expiresAt: new Date(Date.now() + 3_600_000),
        answer: { status: 'EXPIRED', providerStatus: 'Expired' }
      },
      {
        name: 'its invoice lapsed',
        expiresAt: new Date(Date.now() - 1_000),
        answer: { status: 'PENDING', providerStatus: 'Awaiting transfer' }
      }
    ])(
      'does not expire an order paid while the provider is asked, when $name',
      async ({ expiresAt, answer }) => {
        const order = await newOrder({ expiresAt })
        answersAfter(() => prove(order.id), answer)

        await swaps.refreshSwap(order)

        expect(await stored(order.id)).toMatchObject({
          status: 'PENDING',
          paidAt: expect.any(Date)
        })
      }
    )

    describe('with a USDT deposit found by a newer check of the chain', () => {
      const empty = {
        scannedTo: 100,
        txs: [],
        confirmations: 0,
        caughtUp: true
      }
      const newer = {
        scannedTo: 120,
        txs: [{ id: '0xt:0', hash: '0xt', amount: 14, block: 118 }],
        confirmations: 3,
        caughtUp: true
      }

      /** An order whose oldest check is held until a newer one is stored. */
      const orderSeenMeanwhile = async () => {
        const order = await newOrder({
          network: 'polygon',
          bolt11: null,
          amountSats: 0,
          payinAddress: '0x' + 'a1'.repeat(20)
        })
        status.mockResolvedValue({
          status: 'PENDING',
          providerStatus: 'Awaiting transfer'
        })
        watchUsdtDeposit
          .mockImplementationOnce(async () => {
            await swaps.refreshSwap(await stored(order.id))
            expect((await stored(order.id)).payinWatch).toEqual(newer)
            return empty
          })
          .mockResolvedValueOnce(newer)
        return order
      }

      it('refuses the cancel and keeps the deposit', async () => {
        const order = await orderSeenMeanwhile()

        await expect(swaps.cancelSwap(order)).rejects.toMatchObject({
          statusCode: 409
        })
        expect(await stored(order.id)).toMatchObject({
          status: 'PENDING',
          payinWatch: newer
        })
      })

      it('keeps the deposit when an older refresh finishes after it', async () => {
        const order = await orderSeenMeanwhile()

        await swaps.refreshSwap(order)

        expect(await stored(order.id)).toMatchObject({
          status: 'PENDING',
          payinWatch: newer
        })
      })
    })

    it('keeps an order open as paid when its transfer is recorded on another order', async () => {
      const taken = randomUUID()
      await newOrder({ externalId: taken, status: 'COMPLETED' })
      const order = await newOrder()
      status.mockResolvedValue({
        status: 'COMPLETED',
        providerStatus: 'Completed',
        externalId: taken,
        receiptUrl: 'https://wapu.example/receipt.png',
        paid: true
      })

      await swaps.refreshSwap(order)

      expect(await stored(order.id)).toMatchObject({
        status: 'PENDING',
        paidAt: expect.any(Date),
        externalId: order.externalId,
        receiptUrl: null
      })
    })
  }
)
