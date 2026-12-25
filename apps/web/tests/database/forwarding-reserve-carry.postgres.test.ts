import { createHash, randomUUID } from 'node:crypto'
import {
  afterAll,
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

// The leg that carries an unused routing reserve has to satisfy the table's
// CHECK constraints, and so does the receipt that later forwards it: only a
// real Postgres can tell.
const {
  listenerNwcPayment,
  requestDestinationInvoice,
  fetchDestinationMetadata
} = vi.hoisted(() => ({
  listenerNwcPayment: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  fetchDestinationMetadata: vi.fn()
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
  getListenerNwcPayment: vi.fn(async () => null),
  listenerNwcPayment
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
  fetchDestinationMetadata,
  requestDestinationInvoice
}))
vi.mock('@/lib/proxy/local-destination', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/local-destination')>()),
  resolveLocalDestination: vi.fn(async () => null)
}))
vi.mock('@/lib/remote-wallet-forwarding/capture-sweep', () => ({
  sweepMissedPayments: vi.fn()
}))

import { prisma } from '@/lib/prisma'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { putReceiveAction } from '@/lib/remote-wallet-forwarding/service'

const ALICE = 'alice@destination.example'
const BOB = 'bob@destination.example'
const CAROL = 'carol@destination.example'

const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')

describe.runIf(runDatabaseTests)(
  'an unused routing reserve (real Postgres)',
  () => {
    const userId = `carry-user-${randomUUID()}`
    let paid: bigint[] = []
    /** Msats that the destination leaves out of its invoice. */
    let shortfall = 0
    /** Destinations that take no payment for now. */
    let closed: string[] = []

    beforeAll(async () => {
      await prisma.user.create({ data: { id: userId, pubkey: sha256(userId) } })
    })

    beforeEach(() => {
      paid = []
      shortfall = 0
      closed = []
      const preimages = new Map<string, string>()
      fetchDestinationMetadata.mockImplementation(async (address: string) => ({
        callback: 'https://destination.example/cb',
        minSendable: closed.includes(address) ? 100_000_000 : 1,
        maxSendable: 100_000_000,
        commentAllowed: 0,
        metadata: '[]'
      }))
      requestDestinationInvoice.mockImplementation(async ({ amountMsats }) => {
        const preimage = sha256(randomUUID())
        const paymentHash = sha256(Buffer.from(preimage, 'hex'))
        preimages.set(paymentHash, preimage)
        return {
          bolt11: `lnbc-${paymentHash}`,
          paymentHash,
          amountMsats: amountMsats - shortfall,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000)
        }
      })
      // The routing costs nothing, so the whole reserve is left.
      listenerNwcPayment.mockImplementation(async (_config, request) => {
        const attempt =
          await prisma.remoteWalletForwardAttempt.findFirstOrThrow({
            where: { paymentHash: request.paymentHash }
          })
        paid.push(attempt.amountMsats)
        return {
          ok: true,
          status: 'succeeded',
          requestId: request.requestId,
          preimage: preimages.get(request.paymentHash),
          feesPaidMsats: 0
        }
      })
    })

    afterAll(async () => {
      await prisma.remoteWalletReceiveAction.updateMany({
        where: { remoteWallet: { userId } },
        data: { currentRevisionId: null, enabled: false }
      })
      await prisma.user.delete({ where: { id: userId } })
      await prisma.$disconnect()
    })

    /** A wallet that forwards everything it receives, in these shares. */
    async function wallet(shares: Record<string, number>) {
      const walletId = `carry-wallet-${randomUUID()}`
      const destinations = Object.entries(shares).map(
        ([address, allocationBps]) => ({ address, allocationBps })
      )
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
      const { id: actionId } = await prisma.remoteWalletReceiveAction.create({
        data: { remoteWalletId: walletId }
      })
      const { id: revisionId } =
        await prisma.remoteWalletReceiveActionRevision.create({
          data: {
            actionId,
            revision: 1,
            feeBps: 0,
            baseFeeMsats: BigInt(0),
            destinations: {
              create: destinations.map((destination, position) => ({
                ...destination,
                position
              }))
            }
          }
        })
      await prisma.remoteWalletReceiveAction.update({
        where: { id: actionId },
        data: { enabled: true, currentRevisionId: revisionId }
      })
      const pass = async (id: string) => {
        await prisma.remoteWalletForwardReceipt.update({
          where: { id },
          data: { nextRetryAt: new Date(Date.now() - 60_000) }
        })
        return reconcileRemoteWalletForwarding({
          ids: [id],
          walletIds: [walletId]
        })
      }
      const receipts = () =>
        prisma.remoteWalletForwardReceipt.findMany({
          where: { walletId },
          orderBy: { createdAt: 'asc' },
          include: { legs: { orderBy: { position: 'asc' } } }
        })
      return {
        /** Another pass over the first receipt. */
        async again() {
          const [first] = await receipts()
          return pass(first.id)
        },
        /** Receives a payment and runs one pass over it. */
        async receive(amountMsats: number) {
          const receiptId = `carry-receipt-${randomUUID()}`
          await prisma.remoteWalletForwardReceipt.create({
            data: {
              id: receiptId,
              actionId,
              revisionId,
              walletId,
              userId,
              eventKey: receiptId,
              sourcePaymentHash: sha256(receiptId),
              grossAmountMsats: BigInt(amountMsats),
              retainedFeeMsats: BigInt(0),
              targetAmountMsats: BigInt(amountMsats),
              sourceSettledAt: new Date(),
              configRevision: 1
            }
          })
          return pass(receiptId)
        },
        receipts,
        forwardTo: (shares: Record<string, number>) =>
          putReceiveAction(walletId, userId, {
            feeBps: 0,
            baseFeeSats: 0,
            destinations: Object.entries(shares).map(
              ([address, allocationBps]) => ({ address, allocationBps })
            )
          })
      }
    }

    const sum = (amounts: bigint[]) =>
      amounts.reduce((total, amount) => total + amount, BigInt(0))

    it('goes out with the next payment, and every msat is accounted for', async () => {
      const { receive, receipts } = await wallet({ [BOB]: 10_000 })
      // Too small to forward on its own, so it waits for the next one.
      expect(await receive(1_000)).toMatchObject({ completed: 0, failed: 0 })
      expect(await receive(1_000_000)).toMatchObject({
        completed: 1,
        failed: 0
      })

      const first = await receipts()
      expect(first.map(receipt => receipt.status)).toEqual([
        'COMPLETED',
        'COMPLETED'
      ])
      // Each receipt keeps the part of the reserve that came from it.
      const carried = first.map(receipt => {
        const [forwarded, residual, ...rest] = receipt.legs
        expect(rest).toEqual([])
        expect(residual).toMatchObject({
          residual: true,
          status: 'READY',
          destination: BOB,
          requestedAmountMsats: forwarded.unusedRoutingReserveMsats
        })
        return residual.requestedAmountMsats
      })
      expect(sum([...paid, ...carried])).toBe(BigInt(1_001_000))

      expect(await receive(500_000)).toMatchObject({ completed: 1, failed: 0 })

      const second = await receipts()
      expect(second.map(receipt => receipt.status)).toEqual([
        'COMPLETED',
        'COMPLETED',
        'COMPLETED'
      ])
      for (const receipt of second) {
        expect(receipt.forwardedAmountMsats <= receipt.targetAmountMsats).toBe(
          true
        )
      }
      expect(sum(second.map(receipt => receipt.forwardedAmountMsats))).toBe(
        sum(paid)
      )
      // What went out was carried. A carry leaves no carry of its own.
      const legs = second.flatMap(receipt => receipt.legs)
      expect(legs.filter(leg => leg.residual).map(leg => leg.status)).toEqual([
        'SUCCEEDED',
        'SUCCEEDED',
        'READY'
      ])
    })

    it('completes a payment that takes along a carry too small for a share', async () => {
      const { receive, receipts } = await wallet({ [BOB]: 10_000 })
      await receive(1_000_000)
      await prisma.remoteWalletForwardLeg.updateMany({
        where: { destination: BOB, residual: true, status: 'READY' },
        data: { requestedAmountMsats: BigInt(1) }
      })

      shortfall = 10_000
      expect(await receive(20_000)).toMatchObject({ completed: 1, failed: 0 })
      const [{ legs }] = await receipts()
      expect(legs[1]).toMatchObject({
        residual: true,
        status: 'SUCCEEDED',
        forwardedAmountMsats: null
      })
      expect(paid).toHaveLength(2)
    })

    it('is never a payment of its own', async () => {
      const { receive, again, receipts } = await wallet({
        [ALICE]: 5_000,
        [BOB]: 5_000
      })
      closed = [BOB]
      await receive(2_000_000)
      await again()
      expect(paid).toHaveLength(1)

      const [{ legs }] = await receipts()
      expect(legs.map(leg => [leg.residual, leg.status])).toEqual([
        [false, 'SUCCEEDED'],
        [false, 'READY'],
        [true, 'READY']
      ])
      closed = []
      expect(await again()).toMatchObject({ completed: 1, failed: 0 })
      expect(paid).toHaveLength(2)
    })

    it('does not change what the new destinations are owed', async () => {
      const { receive, receipts, forwardTo } = await wallet({
        [ALICE]: 9_999,
        [BOB]: 1
      })
      closed = [BOB]
      await receive(10_000_000)
      await forwardTo({ [CAROL]: 10_000 })

      const [{ legs }] = await receipts()
      expect(legs.find(leg => leg.destination === CAROL)).toMatchObject({
        status: 'READY',
        requestedAmountMsats: BigInt(1_000)
      })
      expect(legs.filter(leg => leg.residual).map(leg => leg.status)).toEqual([
        'READY'
      ])
    })

    it('leaves the date of the receipt it comes from as it was', async () => {
      const { receive, receipts } = await wallet({ [BOB]: 10_000 })
      await receive(1_000_000)
      const [before] = await receipts()
      await receive(1_000_000)
      const [after] = await receipts()
      expect(after.forwardedAmountMsats).toBeGreaterThan(
        before.forwardedAmountMsats
      )
      expect(after.completedAt).toEqual(before.completedAt)
    })
  }
)
