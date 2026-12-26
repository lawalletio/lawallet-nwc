import { createHash, randomUUID } from 'node:crypto'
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

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// One payment can cover several receipts, and the set changes from one attempt
// to the next. What was paid, what is still owed and what has to wait is
// decided over several passes, so the reconciler runs against the real
// Postgres. The listener, the wallet behind it and the destination are the
// only things faked.
const { bridge, destination } = vi.hoisted(() => ({
  bridge: {
    getListenerNwcPayment: vi.fn(),
    listenerNwcPayment: vi.fn(),
    listenerNwcRequest: vi.fn()
  },
  destination: {
    fetchDestinationMetadata: vi.fn(),
    requestDestinationInvoice: vi.fn()
  }
}))

// See `proxy-destination-change.postgres.test.ts`: never DATABASE_URL.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  ...bridge
}))
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({ enabled: true, url: 'http://l' }))
}))
vi.mock('@/lib/wallet/remote-wallet-vault', () => ({
  decryptRemoteWalletConfig: () => ({
    connectionString: 'nostr+walletconnect://source'
  })
}))
vi.mock('@/lib/proxy/lnurl', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/lnurl')>()),
  ...destination
}))
vi.mock('@/lib/proxy/local-destination', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/local-destination')>()),
  resolveLocalDestination: vi.fn(async () => null)
}))
vi.mock('@/lib/remote-wallet-forwarding/capture-sweep', () => ({
  sweepMissedPayments: vi.fn()
}))

import { getListenerConfig } from '@/lib/listener-config'
import { prisma } from '@/lib/prisma'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import {
  putReceiveAction,
  setReceiveActionEnabled
} from '@/lib/remote-wallet-forwarding/service'
import { ListenerUnavailableError } from '@/lib/wallet/drivers/listener-transport'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import * as webhook from '@/app/api/webhooks/nwc/payment-sent/remote-wallet-forward'

const sha256 = (input: string | Buffer) =>
  createHash('sha256').update(input).digest('hex')
const past = () => new Date(Date.now() - 60 * 60_000)

type Answer = 'paid' | 'failed' | 'refused' | 'not_started' | 'unknown' | 'lost'
type Word =
  | 'settled'
  | 'failed'
  | 'not_found'
  | 'pending'
  | 'expired'
  | 'refused'
  | 'unreachable'

/** One invoice the wallet was asked to pay. */
interface Payment {
  /** The legs it was sent for, as they were in the batch at that moment. */
  legs: string[]
  amountMsats: bigint
  preimage: string
  /** The wallet may have it: every submission but one the listener refused. */
  sent: boolean
  feesMsats: number
  /** The wallet's last word is that no money left with it. */
  ruledOut: boolean
  settled: boolean
}

describe.skipIf(!runDatabaseTests)(
  'which receipts a forwarding payment covers (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `coverage-user-${suffix}`

    let payments: Map<string, Payment>
    /** Submissions of a leg that an earlier payment may have paid. */
    let unproven: string[]
    let answer: () => Answer
    let fees: () => number
    let says: (payment: Payment) => Word
    let maxSendable: number
    let interrupt: () => Promise<unknown>
    /** The worker that is sending a payment loses its lease meanwhile. */
    let stall: () => Promise<unknown>
    const requests = new Map<string, unknown>()
    const preimages = new Map<string, string>()

    beforeAll(async () => {
      await prisma.user.create({ data: { id: userId, pubkey: sha256(suffix) } })
      await prisma.lightningAddress.create({
        data: {
          username: `cv${suffix.slice(0, 12)}`,
          userId,
          isPrimary: true,
          mode: 'IDLE'
        }
      })
    })
    afterAll(async () => {
      await prisma.remoteWalletForwardReceipt.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    /** The web server that runs the next pass is this far ahead. */
    const setClock = (aheadMs: number) =>
      vi.useFakeTimers({
        toFake: ['Date'],
        now: performance.timeOrigin + performance.now() + aheadMs
      })

    beforeEach(() => {
      payments = new Map()
      unproven = []
      answer = () => 'paid'
      fees = () => 0
      says = payment => (payment.settled ? 'settled' : 'not_found')
      maxSendable = 100_000_000
      interrupt = async () => {}
      stall = async () => {}
      requests.clear()

      vi.mocked(getListenerConfig).mockImplementation(async () => {
        await interrupt()
        return { enabled: true, url: 'http://l' } as Awaited<
          ReturnType<typeof getListenerConfig>
        >
      })

      bridge.getListenerNwcPayment.mockImplementation(
        async (_config, requestId: string) => requests.get(requestId) ?? null
      )
      bridge.listenerNwcPayment.mockImplementation(async (_config, request) => {
        const { paymentHash, idempotencyScope } = request
        const { amountMsats } =
          await prisma.remoteWalletForwardAttempt.findUniqueOrThrow({
            where: { requestId: request.requestId }
          })
        const legs = (
          await prisma.remoteWalletForwardLeg.findMany({
            where: {
              batchAnchorId: idempotencyScope,
              status: { in: ['PENDING', 'UNKNOWN'] }
            }
          })
        ).map(leg => leg.id)
        for (const [hash, other] of payments) {
          if (
            hash !== paymentHash &&
            !other.ruledOut &&
            other.legs.some(id => legs.includes(id))
          ) {
            unproven.push(hash)
          }
        }
        const before = new Set(payments.keys())
        await stall()
        const journaled = requests.get(request.requestId)
        if (journaled) return journaled
        const { expiresAt } =
          await prisma.remoteWalletForwardAttempt.findUniqueOrThrow({
            where: { requestId: request.requestId }
          })
        // Nobody pays an expired invoice.
        const tooLate = expiresAt <= new Date()
        for (const [hash, other] of payments) {
          if (
            hash !== paymentHash &&
            !before.has(hash) &&
            !tooLate &&
            other.legs.some(id => legs.includes(id))
          ) {
            unproven.push(hash)
          }
        }
        const payment = payments.get(paymentHash) ?? {
          legs,
          amountMsats,
          preimage: preimages.get(paymentHash)!,
          sent: false,
          feesMsats: fees(),
          ruledOut: true,
          settled: false
        }
        payments.set(paymentHash, payment)
        const outcome = tooLate ? 'failed' : answer()
        // `refused` is the wallet's answer to the only request it got: the
        // listener submits an attempt once, however often it is asked to.
        if (outcome !== 'not_started' && !tooLate) {
          payment.sent = true
          payment.ruledOut = outcome === 'refused'
        }
        if (outcome === 'paid') payment.settled = true
        const error = (walletErrorCode: string) => ({
          code: 'wallet_error',
          message: 'no',
          walletErrorCode
        })
        const result = {
          requestId: request.requestId,
          ...(outcome === 'paid'
            ? {
                ok: true,
                status: 'succeeded',
                feesPaidMsats: payment.feesMsats,
                preimage: payment.preimage
              }
            : outcome === 'failed'
              ? {
                  ok: false,
                  status: 'rejected',
                  error: error('PAYMENT_FAILED')
                }
              : outcome === 'refused'
                ? {
                    ok: false,
                    status: 'rejected',
                    error: error('QUOTA_EXCEEDED')
                  }
                : {
                    ok: false,
                    status:
                      outcome === 'not_started' ? 'not_started' : 'unknown',
                    error: { code: outcome, message: outcome }
                  })
        }
        // `lost`: this process never got to the listener, or never heard back.
        if (outcome !== 'not_started' && outcome !== 'lost') {
          requests.set(request.requestId, result)
        }
        return result
      })
      bridge.listenerNwcRequest.mockImplementation(
        async (_config, { params }) => {
          await interrupt()
          const payment = payments.get(params.payment_hash) ?? {
            legs: [],
            amountMsats: BigInt(0),
            preimage: '',
            sent: false,
            feesMsats: 0,
            ruledOut: true,
            settled: false
          }
          const word = says(payment)
          if (word === 'settled') payment.settled = true
          if (word === 'pending') payment.ruledOut = false
          if (word === 'failed' || word === 'not_found') {
            payment.ruledOut = !payment.settled
          }
          if (word === 'not_found' || word === 'refused') {
            throw new DriverRemoteError('no', {
              code: word === 'refused' ? 'RESTRICTED' : 'NOT_FOUND'
            })
          }
          if (word === 'unreachable') throw new ListenerUnavailableError('no')
          return {
            type: 'outgoing',
            state: word,
            ...(word === 'settled'
              ? { preimage: payment.preimage, fees_paid: payment.feesMsats }
              : {})
          }
        }
      )
      destination.fetchDestinationMetadata.mockImplementation(async () => ({
        callback: 'https://destination.example/cb',
        minSendable: 1,
        maxSendable,
        commentAllowed: 0,
        metadata: '[]'
      }))
      destination.requestDestinationInvoice.mockImplementation(
        async ({ amountMsats }) => {
          await interrupt()
          const preimage = sha256(randomUUID())
          const paymentHash = sha256(Buffer.from(preimage, 'hex'))
          preimages.set(paymentHash, preimage)
          return {
            bolt11: `lnbc-${paymentHash}`,
            paymentHash,
            amountMsats,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000)
          }
        }
      )
    })

    async function openWallet() {
      const walletId = `coverage-wallet-${randomUUID()}`
      await prisma.remoteWallet.create({
        data: {
          id: walletId,
          userId,
          name: walletId,
          type: 'NWC',
          config: { mode: 'SEND_RECEIVE' },
          status: 'ACTIVE'
        }
      })
      const sendTo = (name: string) =>
        putReceiveAction(walletId, userId, {
          destinations: [
            { address: `${name}@destination.example`, allocationBps: 10_000 }
          ],
          feeBps: 0,
          baseFeeSats: 0
        })
      await sendTo('bob')
      await setReceiveActionEnabled(walletId, userId, true)
      const ofWallet = { receipt: { walletId } }
      const reconcile = async (scope: {
        ids?: string[]
        walletIds?: string[]
      }) => {
        await prisma.remoteWalletForwardReceipt.updateMany({
          where: { walletId },
          data: { nextRetryAt: past() }
        })
        const result = await reconcileRemoteWalletForwarding(scope)
        expect(result.failed).toBe(0)
      }
      return {
        walletId,
        sendTo,
        enable: (enabled: boolean) =>
          setReceiveActionEnabled(walletId, userId, enabled),
        /** A receipt whose payment has just arrived. */
        async receive(amountMsats = 100_000) {
          const id = `coverage-receipt-${randomUUID()}`
          const action =
            await prisma.remoteWalletReceiveAction.findUniqueOrThrow({
              where: { remoteWalletId: walletId },
              include: {
                currentRevision: { include: { destinations: true } }
              }
            })
          const { currentRevision: revision } = action
          await prisma.remoteWalletForwardReceipt.create({
            data: {
              id,
              actionId: action.id,
              revisionId: revision!.id,
              walletId,
              userId,
              eventKey: id,
              sourcePaymentHash: sha256(id),
              grossAmountMsats: BigInt(amountMsats),
              retainedFeeMsats: BigInt(0),
              targetAmountMsats: BigInt(amountMsats),
              sourceSettledAt: new Date(),
              configRevision: revision!.revision,
              legs: {
                create: {
                  position: 0,
                  destination: revision!.destinations[0].address,
                  allocationBps: 10_000,
                  requestedAmountMsats: BigInt(amountMsats)
                }
              }
            }
          })
          return id
        },
        pass: (id: string) => reconcile({ ids: [id] }),
        passAll: () => reconcile({ walletIds: [walletId] }),
        /** What the receipt route does when the owner asks for a retry. */
        retry: (receiptId: string) =>
          prisma.remoteWalletForwardLeg.updateMany({
            where: { receiptId, status: { in: ['REJECTED', 'EXPIRED'] } },
            data: { status: 'READY', nextRetryAt: new Date(), lastError: null }
          }),
        expireInvoices: () =>
          prisma.remoteWalletForwardAttempt.updateMany({
            where: { leg: ofWallet },
            data: { expiresAt: past(), updatedAt: past() }
          }),
        async expireLease() {
          const data = { leaseExpiresAt: past() }
          await prisma.remoteWalletReceiveAction.update({
            where: { remoteWalletId: walletId },
            data
          })
          await prisma.remoteWalletForwardReceipt.updateMany({
            where: { walletId, leaseOwner: { not: null } },
            data
          })
        },
        /** The wallet reports that a payment went through. */
        async settle(paymentHash: string) {
          const payment = payments.get(paymentHash)!
          payment.settled = true
          payment.ruledOut = false
          const event = {
            type: 'payment_sent' as const,
            eventKey: randomUUID(),
            walletId,
            receivedAt: new Date().toISOString(),
            payment: {
              paymentHash,
              preimage: payment.preimage,
              feesPaidMsats: payment.feesMsats
            }
          } as never
          const attempt = await webhook.findAttempt(event)
          const id = await webhook.settleFromPaymentSent(event, attempt!)
          if (id) await reconcileRemoteWalletForwarding({ ids: [id] })
        },
        receipts: () =>
          prisma.remoteWalletForwardReceipt.findMany({
            where: { walletId },
            include: { legs: { orderBy: { position: 'asc' } } },
            orderBy: { createdAt: 'asc' }
          }),
        attempts: () =>
          prisma.remoteWalletForwardAttempt.findMany({
            where: { leg: ofWallet },
            orderBy: { createdAt: 'asc' }
          }),
        async receipt(id: string) {
          const { legs, ...receipt } =
            await prisma.remoteWalletForwardReceipt.findUniqueOrThrow({
              where: { id },
              include: { legs: { orderBy: { position: 'asc' } } }
            })
          const leg = legs.filter(row => !row.residual).at(-1)!
          return { ...receipt, legs, leg }
        }
      }
    }
    type Wallet = Awaited<ReturnType<typeof openWallet>>

    const hashes = () => [...payments.keys()]
    const next = (...list: Answer[]) => {
      answer = () => list.shift() ?? 'paid'
    }

    describe('a receipt that joined after the first attempt', () => {
      let wallet: Wallet
      let a: string
      let b: string
      beforeEach(async () => {
        wallet = await openWallet()
        a = await wallet.receive()
        says = () => 'failed'
        next('failed', 'unknown')
        await wallet.pass(a)
        await wallet.expireInvoices()
        b = await wallet.receive()
        says = () => 'expired'
        await wallet.pass(a)
        expect([...payments.values()].map(row => row.legs.length)).toEqual([
          1, 2
        ])
      })

      it('waits for the second attempt when the first one settles late', async () => {
        await wallet.settle(hashes()[0])
        await wallet.expireInvoices()
        for (const lookup of ['expired', 'pending', 'refused'] as const) {
          says = () => lookup
          await wallet.pass(b)
          await wallet.pass(a)
        }
        expect(await wallet.receipt(a)).toMatchObject({ status: 'COMPLETED' })
        expect((await wallet.receipt(b)).leg).toMatchObject({
          status: 'UNKNOWN'
        })
        expect(payments.size).toBe(2)

        says = () => 'not_found'
        await wallet.pass(b)
        expect(await wallet.receipt(b)).toMatchObject({ status: 'COMPLETED' })
        expect(payments.size).toBe(3)
        expect(unproven).toEqual([])
      })

      it.each([
        ['the first one first', [0, 1]],
        ['the second one first', [1, 0]]
      ])('keeps both proofs when both settle, %s', async (_order, order) => {
        for (const index of order) await wallet.settle(hashes()[index])
        for (const id of [a, b]) await wallet.pass(id)
        expect(payments.size).toBe(2)
        // The owner sees which receipt both of them cover.
        expect((await wallet.attempts()).map(row => row.status)).toEqual([
          'SUCCEEDED',
          'SUCCEEDED'
        ])
        expect(await wallet.receipt(a)).toMatchObject({
          status: 'COMPLETED',
          lastError: expect.stringContaining('Another payment')
        })
        expect(await wallet.receipt(b)).toMatchObject({
          status: 'COMPLETED',
          lastError: null
        })
      })

      it('shows a second payment that only a lookup finds', async () => {
        says = () => 'not_found'
        await wallet.settle(hashes()[1])
        // The first one goes back to being in doubt, with nothing left to pay.
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: hashes()[0] },
          data: { status: 'UNKNOWN', updatedAt: past() }
        })
        says = () => 'pending'
        await wallet.passAll()
        expect(await wallet.receipt(a)).toMatchObject({ lastError: null })

        await wallet.expireInvoices()
        says = () => 'settled'
        await wallet.passAll()
        expect(await wallet.receipt(a)).toMatchObject({
          status: 'COMPLETED',
          lastError: expect.stringContaining('Another payment')
        })
        expect(await wallet.receipt(b)).toMatchObject({ lastError: null })
      })

      it('does not hold the owner back once its receipts are complete', async () => {
        const first = hashes()[0]
        await wallet.settle(hashes()[1])
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: first },
          data: { status: 'UNKNOWN', inDoubt: true }
        })
        await expect(wallet.sendTo('carol')).resolves.toBeTruthy()
      })
    })

    it('keeps showing it when a third payment of the receipt settles too', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      says = () => 'failed'
      next('failed', 'failed', 'failed')
      for (let round = 0; round < 3; round++) {
        await wallet.pass(a)
        await wallet.expireInvoices()
      }
      expect(payments.size).toBe(3)
      for (const hash of hashes()) await wallet.settle(hash)
      expect(await wallet.receipt(a)).toMatchObject({
        status: 'COMPLETED',
        lastError: expect.stringContaining('Another payment')
      })
    })

    it.each([-5_000, 5_000])(
      'completes both receipts of a payment when the servers are %i ms apart',
      async aheadMs => {
        const wallet = await openWallet()
        setClock(aheadMs)
        const a = await wallet.receive()
        const b = await wallet.receive()
        setClock(0)
        await wallet.pass(a)
        for (const id of [b, a]) {
          await wallet.pass(id)
          expect(await wallet.receipt(id)).toMatchObject({
            status: 'COMPLETED'
          })
        }
        const [first] = payments.values()
        expect(first.legs).toHaveLength(2)
      }
    )

    it('completes only the receipt it paid when an older one joins later', async () => {
      const wallet = await openWallet()
      const b = await wallet.receive(200_000)
      maxSendable = 150_000
      await wallet.pass(b)
      expect((await wallet.receipt(b)).leg.status).toBe('REJECTED')

      const a = await wallet.receive()
      says = () => 'failed'
      next('failed', 'failed')
      await wallet.pass(a)
      maxSendable = 100_000_000
      await wallet.retry(b)
      await wallet.expireInvoices()
      await wallet.pass(a)
      expect([...payments.values()].map(row => row.legs.length)).toEqual([1, 2])

      await wallet.settle(hashes()[0])
      expect(await wallet.receipt(a)).toMatchObject({ status: 'COMPLETED' })
      expect((await wallet.receipt(b)).status).not.toBe('COMPLETED')
      expect((await wallet.receipt(b)).forwardedAmountMsats).toBe(BigInt(0))

      await wallet.pass(b)
      expect(await wallet.receipt(b)).toMatchObject({ status: 'COMPLETED' })
      const last = [...payments.values()].at(-1)!
      expect(last.legs).toContain((await wallet.receipt(b)).leg.id)
      expect(last.legs).not.toContain((await wallet.receipt(a)).leg.id)
    })

    describe('an attempt as an earlier version left it', () => {
      const forget = () =>
        prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: { in: hashes() } },
          data: { coveredLegIds: [] }
        })

      it('covers its whole batch when it is the last one', async () => {
        const wallet = await openWallet()
        setClock(5_000)
        const a = await wallet.receive(10_000)
        const b = await wallet.receive(10_000)
        setClock(0)
        next('unknown')
        await wallet.pass(a)
        await forget()
        // The destination's invoice could be 10 sats below any amount.
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: hashes()[0] },
          data: { amountMsats: { decrement: 9_000 } }
        })
        await wallet.settle(hashes()[0])
        for (const id of [a, b]) {
          expect(await wallet.receipt(id)).toMatchObject({
            status: 'COMPLETED'
          })
        }
      })

      it.each([
        ['by its date', 120_000, 'COMPLETED', 'REJECTED'],
        ['but holds both when the dates are too close', 1_000, null, 'UNKNOWN']
      ])(
        'covers only the first of two receipts, %s',
        async (_case, laterMs, statusOfA, legOfB) => {
          const wallet = await openWallet()
          const a = await wallet.receive()
          says = () => 'failed'
          next('failed', 'failed')
          await wallet.pass(a)
          await wallet.expireInvoices()
          const [{ createdAt }] = await wallet.attempts()
          const b = await wallet.receive()
          await prisma.remoteWalletForwardLeg.updateMany({
            where: { receiptId: b },
            data: { createdAt: new Date(createdAt.getTime() + laterMs) }
          })
          await wallet.pass(a)
          await forget()
          await wallet.settle(hashes()[0])
          if (!statusOfA) {
            // Both say so at once, whoever's pass finds out.
            expect((await wallet.receipt(b)).lastError).toContain('covered')
          }
          await wallet.pass(b)
          if (statusOfA) {
            expect(await wallet.receipt(a)).toMatchObject({ status: statusOfA })
            // Paid on its own by now.
            expect(await wallet.receipt(b)).toMatchObject({
              status: 'COMPLETED'
            })
            expect(payments.size).toBe(3)
          } else {
            for (const id of [a, b]) {
              expect(await wallet.receipt(id)).toMatchObject({
                lastError: expect.stringContaining('may have covered'),
                leg: { status: legOfB }
              })
            }
            expect(payments.size).toBe(2)
          }
        }
      )
    })

    describe('a batch that an earlier version took apart', () => {
      let wallet: Wallet
      let a: string
      let b: string
      let later: string
      const legsOf = (id: string, data: Record<string, unknown>) =>
        prisma.remoteWalletForwardLeg.updateMany({
          where: { receiptId: id },
          data
        })
      /** One payment for two receipts, and a third one that came afterwards. */
      beforeEach(async () => {
        wallet = await openWallet()
        a = await wallet.receive()
        b = await wallet.receive()
        next('unknown')
        says = () => 'pending'
        await wallet.pass(a)
        await wallet.expireInvoices()
        const minutesAgo = (minutes: number) =>
          new Date(Date.now() - minutes * 60_000)
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: hashes()[0] },
          data: {
            coveredLegIds: [],
            inDoubt: false,
            status: 'EXPIRED',
            errorCode: 'invoice_expired',
            createdAt: minutesAgo(5)
          }
        })
        for (const id of [a, b]) {
          await legsOf(id, {
            batchAnchorId: null,
            status: 'READY',
            createdAt: minutesAgo(6)
          })
        }
        later = await wallet.receive()
      })

      it('holds what the payment may have covered, and nothing else', async () => {
        for (const id of [b, a, later]) await wallet.pass(id)
        for (const id of [a, b]) {
          expect(await wallet.receipt(id)).toMatchObject({
            lastError: expect.stringContaining('in flight'),
            leg: { status: 'UNKNOWN' }
          })
        }
        expect(await wallet.receipt(later)).toMatchObject({
          status: 'COMPLETED'
        })
        expect(payments.size).toBe(2)

        says = () => 'not_found'
        for (const id of [b, a]) await wallet.pass(id)
        for (const id of [a, b]) {
          expect(await wallet.receipt(id)).toMatchObject({
            status: 'COMPLETED'
          })
        }
      })

      it('says so when the payment settles', async () => {
        await wallet.pass(b)
        await wallet.settle(hashes()[0])
        for (const id of [b, a, later]) await wallet.pass(id)
        for (const id of [a, b]) {
          expect(await wallet.receipt(id)).toMatchObject({
            lastError: expect.stringContaining('may have covered'),
            leg: { status: 'UNKNOWN' }
          })
        }
        expect(await wallet.receipt(later)).toMatchObject({
          status: 'COMPLETED'
        })
        expect(payments.size).toBe(2)
      })

      it('does not go by the amount when its first leg has left', async () => {
        const { leg } = await wallet.receipt(a)
        // What is left in the batch adds up to what was sent, by chance.
        await legsOf(later, {
          batchAnchorId: leg.id,
          status: 'REJECTED',
          requestedAmountMsats: BigInt(200_000)
        })
        for (const id of [b, a, b]) await wallet.pass(id)
        const [, ...others] = payments.values()
        const paid = others.flatMap(row => row.legs)
        for (const id of [a, b]) {
          expect(paid).not.toContain((await wallet.receipt(id)).leg.id)
        }
      })
    })

    it('finds a payment of a replaced leg that is in no batch any more', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      says = () => 'failed'
      next('failed')
      await wallet.pass(a)
      await prisma.remoteWalletForwardLeg.updateMany({
        where: { receiptId: a },
        data: { batchAnchorId: null, status: 'READY' }
      })
      await wallet.sendTo('carol')
      await wallet.settle(hashes()[0])
      await wallet.pass(a)
      expect(payments.size).toBe(1)
      expect((await wallet.receipt(a)).leg).toMatchObject({
        status: 'UNKNOWN',
        lastError: expect.stringContaining('earlier destination')
      })
    })

    it('goes on with the batch when an earlier destination was paid after all', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      next('refused', 'lost')
      await wallet.pass(a)
      await wallet.sendTo('carol')
      const b = await wallet.receive()
      says = () => 'expired'
      await wallet.pass(a)
      expect([...payments.values()].map(row => row.legs.length)).toEqual([1, 2])

      await wallet.settle(hashes()[0])
      await wallet.expireInvoices()
      says = () => 'not_found'
      for (const id of [a, b, a]) await wallet.pass(id)
      expect(await wallet.receipt(b)).toMatchObject({ status: 'COMPLETED' })
      expect((await wallet.receipt(a)).lastError).toContain(
        'earlier destination'
      )
    })

    it('takes a reserve along again when its payment never went out', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      next('failed', 'unknown', 'unknown')
      says = () => 'failed'
      await wallet.pass(a)
      await wallet.expireInvoices()
      const b = await wallet.receive()
      await wallet.pass(a)
      await wallet.settle(hashes()[0])
      await wallet.expireInvoices()
      await wallet.pass(b)
      await wallet.settle(hashes()[1])
      // The last payment covers a leg that is complete, and a reserve.
      const reserve = `${(await wallet.receipt(a)).leg.id}-reserve`
      expect([...payments.values()][2].legs).toContain(reserve)
      for (const id of [a, b]) {
        expect(await wallet.receipt(id)).toMatchObject({ status: 'COMPLETED' })
      }

      await wallet.expireInvoices()
      says = () => 'not_found'
      await wallet.passAll()
      await wallet.pass(await wallet.receive())
      expect(payments.size).toBe(4)
      expect([...payments.values()][3]).toMatchObject({
        settled: true,
        legs: expect.arrayContaining([reserve])
      })
    })

    it('asks for a new invoice when the amount is the same for other legs', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      const b = await wallet.receive()
      next('not_started')
      await wallet.pass(a)
      await prisma.remoteWalletForwardLeg.updateMany({
        where: { receiptId: b },
        data: { status: 'SUCCEEDED' }
      })
      const c = await wallet.receive()
      await wallet.pass(a)
      const [first, second] = await wallet.attempts()
      expect(second.amountMsats).toBe(first.amountMsats)
      expect(second.paymentHash).not.toBe(first.paymentHash)
      expect(await wallet.receipt(c)).toMatchObject({ status: 'COMPLETED' })
    })

    it('counts a paid reserve once when the owner changes the destination', async () => {
      const wallet = await openWallet()
      const id = await wallet.receive()
      const { leg } = await wallet.receipt(id)
      const paid = {
        receiptId: id,
        destination: leg.destination,
        allocationBps: 6_000,
        status: 'SUCCEEDED' as const
      }
      await prisma.remoteWalletForwardLeg.update({
        where: { id: leg.id },
        data: { allocationBps: 4_000, requestedAmountMsats: BigInt(40_000) }
      })
      await prisma.remoteWalletForwardLeg.createMany({
        data: [
          {
            ...paid,
            position: 1,
            requestedAmountMsats: BigInt(60_000),
            forwardedAmountMsats: BigInt(55_000)
          },
          {
            ...paid,
            position: 2,
            residual: true,
            requestedAmountMsats: BigInt(5_000),
            forwardedAmountMsats: BigInt(5_000)
          }
        ]
      })
      await wallet.sendTo('carol')
      expect((await wallet.receipt(id)).leg).toMatchObject({
        destination: 'carol@destination.example',
        requestedAmountMsats: BigInt(40_000)
      })
    })

    it('credits a stored settlement to a leg that left the batch', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      const b = await wallet.receive()
      next('unknown')
      says = () => 'expired'
      await wallet.pass(a)
      const leg = (await wallet.receipt(b)).leg
      await prisma.remoteWalletForwardLeg.update({
        where: { id: leg.id },
        data: { batchAnchorId: null, status: 'READY' }
      })
      const [{ preimage }] = payments.values()
      await prisma.remoteWalletForwardAttempt.updateMany({
        where: { paymentHash: hashes()[0] },
        data: { status: 'SUCCEEDED', preimage }
      })
      await wallet.pass(b)
      expect(await wallet.receipt(b)).toMatchObject({ status: 'COMPLETED' })
      expect(payments.size).toBe(1)
    })

    it('pays nothing for a leg its owner replaced while its worker was slow', async () => {
      const wallet = await openWallet()
      const a = await wallet.receive()
      says = () => 'failed'
      next('failed')
      await wallet.pass(a)
      const { leg } = await wallet.receipt(a)
      // A reserve carried over, waiting for the next payment.
      await prisma.remoteWalletForwardLeg.create({
        data: {
          receiptId: a,
          position: 1,
          destination: leg.destination,
          allocationBps: 10_000,
          requestedAmountMsats: BigInt(3_000),
          residual: true
        }
      })
      await wallet.expireInvoices()
      interrupt = async () => {
        interrupt = async () => {}
        await wallet.expireLease()
        await wallet.sendTo('carol')
      }
      await wallet.pass(a)
      const [, ...later] = payments.values()
      expect(later.flatMap(row => row.legs)).not.toContain(leg.id)

      // The reserve that went to the earlier destination holds nothing back.
      await wallet.pass(a)
      expect(await wallet.receipt(a)).toMatchObject({ status: 'COMPLETED' })
    })

    describe('while forwarding is paused', () => {
      it('finds out what became of a payment, so that the owner can re-point it', async () => {
        const wallet = await openWallet()
        const a = await wallet.receive()
        next('failed')
        says = () => 'failed'
        await wallet.pass(a)
        await wallet.enable(false)
        // As earlier versions left it: closed, and nobody asked the wallet.
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { paymentHash: hashes()[0] },
          data: { unpaidProof: null }
        })
        await expect(wallet.sendTo('carol')).rejects.toThrow('unknown outcome')

        says = () => 'pending'
        await wallet.passAll()
        await expect(wallet.sendTo('carol')).rejects.toThrow('unknown outcome')

        says = () => 'failed'
        await wallet.passAll()
        await wallet.sendTo('carol')
        await wallet.passAll()
        expect(payments.size).toBe(1)

        await wallet.enable(true)
        await wallet.passAll()
        expect(await wallet.receipt(a)).toMatchObject({ status: 'COMPLETED' })
        expect(payments.size).toBe(2)
      })

      it('credits what settles, and sends nothing', async () => {
        const wallet = await openWallet()
        const a = await wallet.receive()
        next('lost', 'paid')
        says = () => 'expired'
        await wallet.pass(a)
        await wallet.enable(false)
        await wallet.passAll()
        expect(bridge.listenerNwcPayment).toHaveBeenCalledTimes(1)

        const idle = await wallet.receive()
        await wallet.passAll()
        expect(await wallet.receipt(idle)).toMatchObject({ lastError: null })

        await wallet.settle(hashes()[0])
        expect(await wallet.receipt(a)).toMatchObject({ status: 'COMPLETED' })
      })
    })

    /**
     * Up to five receipts and a wallet that answers anything at any time, also
     * against what it said before; owners who retry, re-point and pause; workers
     * that lose their lease; servers whose clocks disagree.
     */
    const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1)
    it.each(SEEDS)(
      'keeps track of every receipt and loses none (seed %i)',
      async seed => {
        let state = seed * 7919
        const random = (below: number) => {
          state = (state * 1103515245 + 12345) % 2147483648
          return Math.floor((state / 2147483648) * below)
        }
        const pick = <T>(options: T[]) => options[random(options.length)]
        const wallet = await openWallet()
        const ids = [await wallet.receive()]
        const outcomes: Answer[] = [
          'paid',
          'failed',
          'failed',
          'failed',
          'refused',
          'not_started',
          'unknown',
          'unknown',
          'lost',
          'lost'
        ]
        const settleOne = async () => {
          const sent = hashes().filter(hash => payments.get(hash)!.sent)
          if (sent.length > 0) await wallet.settle(pick(sent))
        }
        const owner = async () => {
          const act = pick([
            () => wallet.retry(pick(ids)),
            () => wallet.retry(pick(ids)),
            () => wallet.sendTo(pick(['bob', 'carol'])),
            () => wallet.enable(random(3) > 0)
          ])
          // A change is refused while an outcome is unknown.
          await act().catch((error: Error) =>
            expect(error.message).toMatch(/unknown outcome|completed legs/)
          )
        }
        answer = () => pick(outcomes)
        fees = () => pick([0, 1_000, 5_000])
        says = payment =>
          payment.settled && random(3) > 0
            ? 'settled'
            : pick([
                'not_found',
                'refused',
                'unreachable',
                ...(payment.sent
                  ? (['failed', 'failed', 'pending', 'expired'] as const)
                  : [])
              ])
        let nested = false
        interrupt = async () => {
          if (nested || random(6) > 0) return
          nested = true
          await pick([
            settleOne,
            async () => {
              await wallet.expireLease()
              await wallet.pass(pick(ids))
            },
            async () => {
              await wallet.expireLease()
              await owner()
            },
            async () => {
              if (ids.length < 5) ids.push(await wallet.receive())
            }
          ])()
          nested = false
        }

        stall = async () => {
          if (nested || random(4) > 0) return
          nested = true
          await wallet.expireLease()
          if (random(2) === 0) await wallet.expireInvoices()
          await wallet.pass(pick(ids))
          nested = false
        }

        for (let step = 0; step < 16; step++) {
          setClock(pick([0, 0, -5_000, 5_000]))
          maxSendable = pick([100_000_000, 100_000_000, 150_000])
          await pick([
            async () => {
              if (ids.length < 5) {
                ids.push(await wallet.receive(pick([60_000, 100_000, 200_000])))
              }
            },
            () => wallet.expireInvoices(),
            () => wallet.expireInvoices(),
            owner,
            settleOne,
            wallet.passAll,
            () => wallet.pass(pick(ids)),
            () => wallet.pass(pick(ids)),
            () => wallet.pass(pick(ids)),
            () => wallet.pass(pick(ids))
          ])()
        }
        expect(unproven).toEqual([])

        // From here on the wallet tells the truth and nothing else happens.
        setClock(0)
        answer = () => 'paid'
        says = payment => (payment.settled ? 'settled' : 'not_found')
        interrupt = async () => {}
        stall = async () => {}
        maxSendable = 100_000_000
        await wallet.enable(true)
        for (let round = 0; round < 4; round++) {
          await wallet.expireInvoices()
          await wallet.passAll()
          for (const id of ids) await wallet.pass(id)
        }
        expect(unproven).toEqual([])

        const receipts = await wallet.receipts()
        const settled = [...payments.values()].filter(row => row.settled)
        const paidFor = (legId: string) =>
          settled.filter(row => row.legs.includes(legId)).length
        const sum = (values: (bigint | null)[]) =>
          values.reduce<bigint>(
            (total, value) => total + (value ?? BigInt(0)),
            BigInt(0)
          )
        for (const receipt of receipts) {
          const legs = receipt.legs.filter(leg => leg.status !== 'SUPERSEDED')
          const replaced = receipt.legs.filter(
            leg => leg.status === 'SUPERSEDED'
          )
          // Everything is owed once, whoever it is owed to.
          expect(
            sum(
              legs
                .filter(leg => !leg.residual)
                .map(leg => leg.requestedAmountMsats)
            )
          ).toBe(receipt.targetAmountMsats)
          for (const leg of legs) {
            if (leg.status !== 'SUCCEEDED') continue
            // A payment covered it, and all of it is accounted for.
            expect(paidFor(leg.id)).toBeGreaterThan(0)
            expect(
              (leg.forwardedAmountMsats ?? BigInt(0)) +
                leg.destinationShortfallMsats +
                leg.routingReserveMsats
            ).toBe(leg.requestedAmountMsats)
            expect(
              leg.routingFeeMsats! +
                leg.unusedRoutingReserveMsats -
                leg.routingFeeOverageMsats
            ).toBe(leg.routingReserveMsats)
            // What the fees did not use goes out with the next payment.
            if (!leg.residual && leg.unusedRoutingReserveMsats > BigInt(0)) {
              expect(
                legs.find(row => row.id === `${leg.id}-reserve`)
              ).toMatchObject({
                requestedAmountMsats: leg.unusedRoutingReserveMsats
              })
            }
          }
          // It is complete, or its owner can see why it is not.
          const elsewhere = replaced.some(leg => paidFor(leg.id) > 0)
          if (receipt.status !== 'COMPLETED') {
            expect(elsewhere).toBe(true)
            expect(receipt.lastError).toContain('earlier destination')
          } else if (
            elsewhere ||
            legs.some(leg => !leg.residual && paidFor(leg.id) > 1)
          ) {
            expect(receipt.lastError).toContain('Another payment')
          }
        }
        const legs = receipts.flatMap(receipt => receipt.legs)
        const forwarded = sum(legs.map(leg => leg.forwardedAmountMsats))
        const sent = sum(settled.map(row => row.amountMsats))
        // Nobody waits for a reserve that the next payment cannot take along.
        expect(
          legs.filter(
            leg => leg.residual && ['PENDING', 'UNKNOWN'].includes(leg.status)
          )
        ).toEqual([])
        const credited = new Set(
          legs.filter(leg => leg.status === 'SUCCEEDED').map(leg => leg.id)
        )
        expect(sent).toBeGreaterThanOrEqual(forwarded)
        if (
          settled.every(row =>
            row.legs.every(id => credited.has(id) && paidFor(id) === 1)
          )
        ) {
          expect(sent).toBe(forwarded)
        }
        // The owner can always move on.
        await wallet.sendTo('dave')
      }
    )
  }
)
