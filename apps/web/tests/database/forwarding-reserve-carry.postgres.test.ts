import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The leg that carries an unused routing reserve has to satisfy the table's
// CHECK constraints, and so does the receipt that later forwards it: only a
// real Postgres can tell.
const { listenerNwcPayment, requestDestinationInvoice } = vi.hoisted(() => ({
  listenerNwcPayment: vi.fn(),
  requestDestinationInvoice: vi.fn()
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
  fetchDestinationMetadata: vi.fn(async () => ({
    callback: 'https://destination.example/cb',
    minSendable: 1,
    maxSendable: 100_000_000,
    commentAllowed: 0,
    metadata: '[]'
  })),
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

const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')

describe.runIf(runDatabaseTests)(
  'an unused routing reserve (real Postgres)',
  () => {
    const id = randomUUID()
    const userId = `carry-user-${id}`
    const walletId = `carry-wallet-${id}`
    const paid: bigint[] = []
    let actionId: string
    let revisionId: string

    beforeAll(async () => {
      const preimages = new Map<string, string>()
      requestDestinationInvoice.mockImplementation(async ({ amountMsats }) => {
        const preimage = sha256(randomUUID())
        const paymentHash = sha256(Buffer.from(preimage, 'hex'))
        preimages.set(paymentHash, preimage)
        return {
          bolt11: `lnbc-${paymentHash}`,
          paymentHash,
          amountMsats,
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
      await prisma.user.create({ data: { id: userId, pubkey: sha256(userId) } })
      await prisma.remoteWallet.create({
        data: {
          id: walletId,
          userId,
          name: `Carry ${id}`,
          type: 'NWC',
          config: {},
          status: 'ACTIVE'
        }
      })
      const action = await prisma.remoteWalletReceiveAction.create({
        data: { remoteWalletId: walletId }
      })
      const revision = await prisma.remoteWalletReceiveActionRevision.create({
        data: {
          actionId: action.id,
          revision: 1,
          feeBps: 0,
          baseFeeMsats: BigInt(0),
          destinations: {
            create: {
              address: 'bob@destination.example',
              allocationBps: 10_000,
              position: 0
            }
          }
        }
      })
      await prisma.remoteWalletReceiveAction.update({
        where: { id: action.id },
        data: { enabled: true, currentRevisionId: revision.id }
      })
      actionId = action.id
      revisionId = revision.id
    })

    afterAll(async () => {
      await prisma.remoteWalletReceiveAction.updateMany({
        where: { remoteWalletId: walletId },
        data: { currentRevisionId: null, enabled: false }
      })
      await prisma.user.delete({ where: { id: userId } })
      await prisma.$disconnect()
    })

    /** Receives a payment and runs one pass over it. */
    async function receive(amountMsats: number) {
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
      return reconcileRemoteWalletForwarding({
        ids: [receiptId],
        walletIds: [walletId]
      })
    }

    const receipts = () =>
      prisma.remoteWalletForwardReceipt.findMany({
        where: { walletId },
        orderBy: { createdAt: 'asc' },
        include: { legs: { orderBy: { position: 'asc' } } }
      })
    const sum = (amounts: bigint[]) =>
      amounts.reduce((total, amount) => total + amount, BigInt(0))

    it('goes out with the next payment, and every msat is accounted for', async () => {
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
          destination: 'bob@destination.example',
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
  }
)
