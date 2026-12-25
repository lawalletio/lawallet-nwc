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
import { http, HttpResponse } from 'msw'
import type { Swap } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { server } from '@/tests/mocks/server'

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
    /** Runs once, right after the locked order was read and before its write. */
    let afterRead: (() => Promise<unknown>) | undefined
    const providerOff = new Set<string>()
    /** Runs the real Wapu client instead of `status`. */
    let realWapu = false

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
      answer: object = {
        status: 'PENDING',
        providerStatus: 'Awaiting transfer'
      }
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
          },
          swap: {
            async findUniqueOrThrow({ args, query }) {
              const row = await query(args)
              const run = afterRead
              afterRead = undefined
              await run?.()
              return row
            }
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
        getIntegrationConfig: vi.fn(async (id: string) => ({
          enabled: !providerOff.has(id),
          configured: true,
          values: { wapu_api_key: 'k' }
        }))
      }))
      const wapu = await vi.importActual<
        typeof import('@/lib/integrations/wapu')
      >('@/lib/integrations/wapu')
      vi.doMock('@/lib/integrations/wapu', () => ({
        wapuProvider: (...args: Parameters<typeof wapu.wapuProvider>) =>
          realWapu ? wapu.wapuProvider(...args) : { status },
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
      afterRead = undefined
      providerOff.clear()
      realWapu = false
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

    // The proof lands between the read and the write of the same transaction, so
    // only the row lock makes it wait.
    it('does not close an order paid between the read and the write of its status', async () => {
      const order = await newOrder()
      status.mockResolvedValue({
        status: 'PENDING',
        providerStatus: 'Awaiting transfer'
      })
      let proof: Promise<unknown> | undefined
      afterRead = async () => {
        proof = prove(order.id)
        // Without the lock it finishes here; with it, it waits for the write.
        await Promise.race([proof, new Promise(r => setTimeout(r, 500))])
      }

      await swaps.cancelSwap(order)
      expect(proof).toBeDefined()
      await proof

      expect(await stored(order.id)).toMatchObject({
        status: 'PENDING',
        paidAt: expect.any(Date)
      })
    })

    it('reopens an order canceled while a refresh was being told that it is paid', async () => {
      const order = await newOrder()
      answersAfter(
        async () => {
          status.mockResolvedValueOnce({
            status: 'PENDING',
            providerStatus: 'Awaiting transfer'
          })
          const canceled = await swaps.cancelSwap(await stored(order.id))
          expect(canceled.status).toBe('CANCELED')
        },
        { status: 'PENDING', providerStatus: 'Sats received', paid: true }
      )

      await swaps.refreshSwap(order)

      expect(await stored(order.id)).toMatchObject({
        status: 'PENDING',
        providerStatus: 'Sats received',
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

    describe('the reconcile pass', () => {
      const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 3600_000)
      const followed = async (data: Partial<Swap>) => {
        const before = await swaps.countFollowedSwaps()
        await newOrder(data)
        return (await swaps.countFollowedSwaps()) - before
      }

      it.each([
        ['a recent order', 6, 0.01, 1],
        ['an old one checked in the last day', 8, 0.5, 0],
        ['an old one checked more than a day ago', 8, 1.1, 1],
        ['one of any age', 400, 1.1, 1]
      ])('counts %s', async (_label, created, checked, count) => {
        for (const paidAt of [null, daysAgo(created)]) {
          expect(
            await followed({
              createdAt: daysAgo(created),
              updatedAt: daysAgo(checked),
              paidAt
            })
          ).toBe(count)
        }
      })

      it('reaches a live order behind a full batch of a disabled provider', async () => {
        await prisma.swap.deleteMany({ where: { userId } })
        providerOff.add('bullbitcoin')
        for (let i = 0; i < 25; i++) {
          await newOrder({ provider: 'bullbitcoin', updatedAt: daysAgo(2) })
        }
        const live = await newOrder({ updatedAt: daysAgo(1) })
        status.mockResolvedValue({
          status: 'COMPLETED',
          providerStatus: 'Completed',
          paid: true
        })

        await swaps.reconcilePendingSwaps()
        await swaps.reconcilePendingSwaps()

        expect((await stored(live.id)).status).toBe('COMPLETED')
      })
    })

    describe('two orders for the same amount, of which one was paid', () => {
      let unpaid: Swap
      let paid: Swap
      let unpaidDeposit: string
      /** Whether Wapu names the transfer on the paid order. */
      let named: boolean

      beforeEach(async () => {
        await prisma.swap.deleteMany({ where: { userId } })
        realWapu = true
        unpaidDeposit = 'Pending'
        named = true
        const lapsed = new Date(Date.now() - 60_000)
        // First in the pass: the one checked longest ago.
        unpaid = await newOrder({
          expiresAt: lapsed,
          updatedAt: new Date(Date.now() - 120_000)
        })
        paid = await newOrder({ expiresAt: lapsed })
        server.use(
          http.get('*/transactions/direct-fiat/tentatives', () =>
            HttpResponse.json({
              tentatives: [
                { funding_transaction_id: unpaid.externalId },
                {
                  funding_transaction_id: paid.externalId,
                  executed_transaction_id: named ? `fiat-${paid.id}` : null
                }
              ]
            })
          ),
          http.get('*/transactions/my_transactions', () =>
            HttpResponse.json([
              {
                transaction_id: unpaid.externalId,
                type: 'deposit',
                status: unpaidDeposit
              },
              {
                transaction_id: paid.externalId,
                type: 'deposit',
                status: 'Completed'
              },
              {
                transaction_id: `fiat-${paid.id}`,
                type: 'fiat_transfer',
                status: 'Completed',
                payment_amount: 20_000,
                payment_currency: 'ARS',
                created_at: new Date().toISOString(),
                receipt_image_url: 'https://receipts.example/1'
              }
            ])
          )
        )
      })

      it('gives the transfer to the paid one', async () => {
        await swaps.reconcilePendingSwaps()

        expect(await stored(unpaid.id)).toMatchObject({
          status: 'PENDING',
          paidAt: null,
          externalId: unpaid.externalId,
          receiptUrl: null
        })
        expect(await stored(paid.id)).toMatchObject({
          status: 'COMPLETED',
          paidAt: expect.any(Date),
          externalId: `fiat-${paid.id}`,
          receiptUrl: 'https://receipts.example/1'
        })
      })

      it('gives it only to the order that names it when both were paid', async () => {
        unpaidDeposit = 'Completed'

        await swaps.reconcilePendingSwaps()

        expect(await stored(unpaid.id)).toMatchObject({
          status: 'PENDING',
          providerStatus: 'Sats received',
          paidAt: expect.any(Date),
          externalId: unpaid.externalId,
          receiptUrl: null
        })
        expect(await stored(paid.id)).toMatchObject({
          status: 'COMPLETED',
          externalId: `fiat-${paid.id}`
        })
      })

      it('gives it to neither while no order names it', async () => {
        named = false

        await swaps.reconcilePendingSwaps()

        expect(await stored(paid.id)).toMatchObject({
          status: 'PENDING',
          paidAt: expect.any(Date),
          externalId: paid.externalId,
          receiptUrl: null
        })
        expect((await stored(unpaid.id)).receiptUrl).toBeNull()
      })

      it('leaves the unpaid one canceled when it was canceled during the pass', async () => {
        beforeLock = async () => {
          beforeLock = undefined
          await prisma.swap.update({
            where: { id: unpaid.id },
            data: { status: 'CANCELED' }
          })
        }

        await swaps.reconcilePendingSwaps()

        expect(await stored(unpaid.id)).toMatchObject({
          status: 'CANCELED',
          paidAt: null,
          receiptUrl: null
        })
        expect((await stored(paid.id)).status).toBe('COMPLETED')
      })
    })
  }
)
