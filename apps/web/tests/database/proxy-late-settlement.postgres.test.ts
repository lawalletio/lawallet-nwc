import { createHash, createHmac, randomUUID } from 'node:crypto'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { NextRequest } from 'next/server'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const SECRET = 'listener-shared-secret-0123456789abcdef!'

// The webhook, the settlement lookup and the reconciler race for the same two
// rows, so all of them run against the real Postgres. Only what leaves the
// database is stubbed: the listener, the wallet and the destination.
const {
  listenerNwcRequest,
  listenerNwcPayment,
  requestDestinationInvoice,
  lookupInvoice
} = vi.hoisted(() => ({
  listenerNwcRequest: vi.fn(),
  listenerNwcPayment: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))

// Bound to the guarded URL, never DATABASE_URL: this file can only write to a
// disposable `_test` / `_e2e` database.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})

vi.mock('next/server', async importActual => ({
  ...(await importActual<typeof import('next/server')>()),
  after: vi.fn()
}))

vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({
    enabled: true,
    url: 'http://listener',
    secret: SECRET,
    requestTimeoutMs: 10000
  }))
}))

vi.mock('@/lib/proxy/config', () => ({
  holdProxyWallet: async () => true,
  getProxySettlementConfig: vi.fn(async () => ({
    row: { walletId: '__lawallet_proxy__' },
    connectionString: 'nwc',
    receiptPrivateKey: null
  }))
}))

vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  getListenerNwcPayment: vi.fn(async () => null),
  listenerNwcRequest,
  listenerNwcPayment
}))

vi.mock('@/lib/wallet/drivers', async importActual => ({
  ...(await importActual<typeof import('@/lib/wallet/drivers')>()),
  driverForWallet: () => ({ driver: { lookupInvoice }, config: {} })
}))

vi.mock('@/lib/proxy/lnurl', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/lnurl')>()),
  fetchDestinationMetadata: vi.fn(async () => ({
    tag: 'payRequest',
    callback: 'https://destination.example/cb',
    minSendable: 1,
    maxSendable: 100_000_000,
    metadata: '[]'
  })),
  requestDestinationInvoice
}))

vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: vi.fn() }
}))

import { prisma } from '@/lib/prisma'
import { POST as webhook } from '@/app/api/webhooks/nwc/route'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { settleInvoiceFromWallet } from '@/lib/invoices/settle-from-wallet'

/** Source invoices the proxy wallet says it was paid for. */
const paidSourceHashes = new Set<string>()

const sha256 = (input: string | Buffer) =>
  createHash('sha256').update(input).digest('hex')

describe.skipIf(!runDatabaseTests)(
  'LUD-16 proxy payment proven after its source invoice expired (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `late-user-${suffix}`
    let proxyWalletId: string
    let proxyConfigBefore: {
      walletId: string
      lastListenerSeenAt: Date | null
      lastCronAt: Date | null
      updatedAt: Date
    } | null

    beforeAll(async () => {
      await prisma.user.create({
        data: { id: userId, pubkey: sha256(`pubkey-${suffix}`) }
      })
      proxyConfigBefore = await prisma.proxyServiceConfig.findUnique({
        where: { id: 'default' }
      })
      proxyWalletId = (
        proxyConfigBefore ??
        (await prisma.proxyServiceConfig.create({ data: { id: 'default' } }))
      ).walletId
    })

    afterAll(async () => {
      // Deleting the invoices cascades to their payments and attempts.
      await prisma.invoice.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      if (proxyConfigBefore) {
        // Raw, so `updatedAt` goes back too instead of being bumped again.
        await prisma.$executeRaw`
          UPDATE "ProxyServiceConfig"
             SET "lastListenerSeenAt" = ${proxyConfigBefore.lastListenerSeenAt},
                 "lastCronAt" = ${proxyConfigBefore.lastCronAt},
                 "updatedAt" = ${proxyConfigBefore.updatedAt}
           WHERE "id" = 'default'
        `
      } else {
        await prisma.proxyServiceConfig.deleteMany({ where: { id: 'default' } })
      }
      await prisma.$disconnect()
    })

    beforeEach(() => {
      vi.clearAllMocks()
      // One destination invoice and preimage per request, as a provider would.
      paidSourceHashes.clear()
      requestDestinationInvoice.mockImplementation(async () => {
        const preimage = sha256(randomUUID())
        const paymentHash = sha256(Buffer.from(preimage, 'hex'))
        listenerNwcPayment.mockResolvedValue({
          ok: true,
          status: 'succeeded',
          preimage,
          feesPaidMsats: 0
        })
        return {
          bolt11: `lnbc-destination-${paymentHash}`,
          paymentHash,
          amountMsats: 9_950,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000)
        }
      })
      // The proxy wallet: it knows which source invoices were paid to it.
      listenerNwcRequest.mockImplementation(
        async (_bridge, { params }: { params: { payment_hash: string } }) =>
          paidSourceHashes.has(params.payment_hash)
            ? { state: 'settled', amount: 10_000 }
            : { state: 'expired' }
      )
    })

    /** A payment whose source invoice is past its expiry, not yet reconciled. */
    async function overduePayment() {
      const id = randomUUID()
      const preimage = sha256(`preimage-${id}`)
      const invoice = await prisma.invoice.create({
        data: {
          id: `late-invoice-${id}`,
          userId,
          amountSats: 10,
          bolt11: `lnbc-source-${id}`,
          description: 'late settlement',
          paymentHash: sha256(Buffer.from(preimage, 'hex')),
          purpose: 'LUD16_PAYMENT',
          status: 'PENDING',
          expiresAt: new Date(Date.now() - 1_000)
        }
      })
      const payment = await prisma.proxyPayment.create({
        data: {
          id: `late-payment-${id}`,
          invoiceId: invoice.id,
          username: `late${suffix.slice(0, 12)}`,
          destination: 'alice@destination.example',
          feeBps: 50,
          grossAmountMsats: BigInt(10_000),
          serviceFeeMsats: BigInt(50),
          destinationAmountMsats: BigInt(9_950),
          status: 'PENDING_INBOUND',
          nextRetryAt: new Date(Date.now() - 24 * 60 * 60 * 1000)
        }
      })
      return { id: payment.id, invoice, preimage }
    }

    type Seeded = Awaited<ReturnType<typeof overduePayment>>

    async function expiredPayment() {
      const seeded = await overduePayment()
      await reconcileProxyPayments({ ids: [seeded.id] })
      expect(await state(seeded)).toMatchObject({
        status: 'EXPIRED',
        invoice: { status: 'EXPIRED' }
      })
      return seeded
    }

    const state = ({ id }: Seeded) =>
      prisma.proxyPayment.findUniqueOrThrow({
        where: { id },
        include: { invoice: true, attempts: true }
      })

    /** The listener reporting that the payer did pay. */
    async function paymentReceived(
      { invoice, preimage }: Seeded,
      { sameWallet = true } = {}
    ) {
      if (sameWallet) paidSourceHashes.add(invoice.paymentHash)
      const body = JSON.stringify({
        type: 'payment_received',
        eventKey: `late-event-${randomUUID()}`,
        walletId: proxyWalletId,
        receivedAt: Date.now(),
        payment: {
          paymentHash: invoice.paymentHash,
          preimage,
          amountMsats: 10_000,
          settledAt: Math.floor(Date.now() / 1000) - 5,
          transaction: { amount: 10_000 }
        }
      })
      const timestamp = String(Date.now())
      const response = await webhook(
        new NextRequest('http://localhost:3000/api/webhooks/nwc', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-lawallet-timestamp': timestamp,
            'x-lawallet-signature':
              'sha256=' +
              createHmac('sha256', SECRET)
                .update(`${timestamp}.${body}`)
                .digest('hex')
          },
          body
        })
      )
      expect(response.status).toBe(200)
      return (await response.json()) as { settlementIds: string[] }
    }

    async function expectForwardedOnce(seeded: Seeded) {
      const payment = await state(seeded)
      expect(payment).toMatchObject({
        status: 'COMPLETED',
        sourcePreimage: seeded.preimage,
        invoice: { status: 'PAID', preimage: seeded.preimage }
      })
      expect(payment.attempts).toHaveLength(1)
      expect(listenerNwcPayment).toHaveBeenCalledOnce()
    }

    it('forwards it once the webhook proves the payer paid', async () => {
      const seeded = await expiredPayment()

      expect(await paymentReceived(seeded)).toMatchObject({
        settlementIds: [seeded.id]
      })
      expect(await state(seeded)).toMatchObject({
        status: 'PENDING_INBOUND',
        sourcePaidAt: null,
        lastError: null,
        invoice: { status: 'PAID' }
      })

      await reconcileProxyPayments({ ids: [seeded.id] })
      await expectForwardedOnce(seeded)
    })

    it('forwards it once when two webhooks and two reconcilers race', async () => {
      const seeded = await expiredPayment()

      const reconcile = () => reconcileProxyPayments({ ids: [seeded.id] })
      await Promise.all([
        paymentReceived(seeded).then(reconcile),
        paymentReceived(seeded).then(reconcile),
        reconcile(),
        reconcile()
      ])
      // A redelivery after the fact changes nothing.
      await paymentReceived(seeded)
      await reconcileProxyPayments({ ids: [seeded.id] })

      await expectForwardedOnce(seeded)
    })

    it('never forwards from a wallet that did not receive the payment', async () => {
      const seeded = await expiredPayment()

      await paymentReceived(seeded, { sameWallet: false })
      await reconcileProxyPayments({ ids: [seeded.id] })

      expect(listenerNwcPayment).not.toHaveBeenCalled()
      expect(await state(seeded)).toMatchObject({
        status: 'BLOCKED',
        lastError: expect.stringMatching(/does not confirm/),
        attempts: [],
        invoice: { status: 'PAID' }
      })

      // It recovers once the wallet that received it is configured.
      paidSourceHashes.add(seeded.invoice.paymentHash)
      await prisma.proxyPayment.update({
        where: { id: seeded.id },
        data: { nextRetryAt: new Date() }
      })
      await reconcileProxyPayments({ ids: [seeded.id] })
      await expectForwardedOnce(seeded)
    })

    it('claims work due now even when the database clock is behind', async () => {
      const seeded = await expiredPayment()
      paidSourceHashes.add(seeded.invoice.paymentHash)
      await prisma.proxyPayment.update({
        where: { id: seeded.id },
        data: {
          status: 'PENDING_INBOUND',
          nextRetryAt: new Date(Date.now() + 2_000)
        }
      })

      expect(await reconcileProxyPayments({ ids: [seeded.id] })).toMatchObject({
        claimed: 1
      })
    })

    it('recovers a payment left EXPIRED next to a PAID invoice', async () => {
      const seeded = await expiredPayment()
      await prisma.invoice.update({
        where: { id: seeded.invoice.id },
        data: {
          status: 'PAID',
          preimage: seeded.preimage,
          paidAt: new Date()
        }
      })

      await paymentReceived(seeded)
      await reconcileProxyPayments({ ids: [seeded.id] })

      await expectForwardedOnce(seeded)
    })

    it('forwards it when a verify already under way comes back settled', async () => {
      const seeded = await expiredPayment()
      paidSourceHashes.add(seeded.invoice.paymentHash)
      lookupInvoice.mockResolvedValue({
        settled: true,
        preimage: seeded.preimage,
        settledAt: Date.now()
      })

      await expect(
        settleInvoiceFromWallet(
          {
            ...seeded.invoice,
            remoteWallet: null,
            proxyPayment: { id: seeded.id }
          },
          { source: 'lud21_verify' }
        )
      ).resolves.toMatchObject({ outcome: 'settled' })

      // The settlement schedules its own reconcile; make sure one has run.
      await reconcileProxyPayments({ ids: [seeded.id] })
      await vi.waitFor(() => expectForwardedOnce(seeded))
    })

    it('does not expire a payment the webhook settled during the lookup', async () => {
      const seeded = await overduePayment()
      listenerNwcRequest.mockImplementation(async () => {
        await paymentReceived(seeded)
        return { state: 'expired' }
      })

      await reconcileProxyPayments({ ids: [seeded.id] })

      const payment = await state(seeded)
      expect(payment.status).not.toBe('EXPIRED')
      expect(payment).toMatchObject({
        sourcePreimage: seeded.preimage,
        invoice: { status: 'PAID' }
      })
    })
  }
)
