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

// What a pass may do depends on what earlier passes left in the attempts of the
// same invoice, so both reconcilers run whole sequences against the real
// Postgres. The listener and the wallet behind it are the only things faked.
const { bridge, requestDestinationInvoice } = vi.hoisted(() => ({
  bridge: {
    getListenerNwcPayment: vi.fn(),
    listenerNwcPayment: vi.fn(),
    listenerNwcRequest: vi.fn()
  },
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
  ...bridge
}))
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({ enabled: true, url: 'http://l' }))
}))
vi.mock('@/lib/proxy/config', () => ({
  getProxySettlementConfig: vi.fn(async () => ({
    connectionString: 'nostr+walletconnect://proxy',
    receiptPrivateKey: null,
    row: { walletId: 'proxy-wallet' }
  }))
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
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { ListenerUnavailableError } from '@/lib/wallet/drivers/listener-transport'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'

const sha256 = (input: string | Buffer) =>
  createHash('sha256').update(input).digest('hex')
const past = () => new Date(Date.now() - 60_000)

/** What the listener answers to one submission. */
const rejected = (walletErrorCode: string) => ({
  ok: false,
  status: 'rejected',
  error: { code: 'wallet_error', message: 'no', walletErrorCode }
})
const notStarted = {
  ok: false,
  status: 'not_started',
  error: { code: 'wallet_not_ready', message: 'no relay' }
}
const unknown = {
  ok: false,
  status: 'unknown',
  error: { code: 'outcome_unknown', message: 'timeout' }
}
const paid = { ok: true, status: 'succeeded', feesPaidMsats: 0 }

/** What the wallet answers to a lookup. */
const notFound = () => {
  throw new DriverRemoteError('NWC wallet error (NOT_FOUND): no', {
    code: 'NOT_FOUND'
  })
}
const unreachable = () => {
  throw new ListenerUnavailableError('Listener bridge request failed')
}
const failed = (at?: Date) => () => ({
  state: 'failed',
  ...(at ? { created_at: Math.floor(at.getTime() / 1000) } : {})
})
const expired = () => ({ type: 'outgoing', state: 'expired' })

interface Row {
  id: string
  attemptNo: number
  status: string
  errorCode: string | null
}
interface Forward {
  pass(): Promise<{ completed: number; failed: number }>
  attempts(): Promise<Row[]>
  update(attemptNo: number, data: Record<string, unknown>): Promise<unknown>
}

describe.skipIf(!runDatabaseTests)(
  'when a forward may be paid again (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `proof-user-${suffix}`
    const username = `pf${suffix.slice(0, 12)}`
    /** preimage by payment hash */
    const preimages = new Map<string, string>()

    beforeAll(async () => {
      await prisma.user.create({ data: { id: userId, pubkey: sha256(suffix) } })
      await prisma.lightningAddress.create({
        data: { username, userId, isPrimary: true, mode: 'IDLE' }
      })
    })
    afterAll(async () => {
      await prisma.remoteWalletForwardReceipt.deleteMany({ where: { userId } })
      await prisma.invoice.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
    })
    beforeEach(() => {
      vi.clearAllMocks()
      const journal = new Map<string, unknown>()
      bridge.getListenerNwcPayment.mockImplementation(
        async (_config, requestId: string) => journal.get(requestId) ?? null
      )
      bridge.listenerNwcPayment.mockReset()
      payments = []
      bridge.listenerNwcPayment.mockImplementation(async (_config, request) => {
        payments.push(request.invoice)
        const answer = answers.shift() ?? paid
        const stored =
          answer === paid
            ? {
                ...paid,
                requestId: request.requestId,
                preimage: preimages.get(request.paymentHash)
              }
            : { ...answer, requestId: request.requestId }
        // As when this process never reached the listener: no journal entry.
        if (answer !== notStarted) journal.set(request.requestId, stored)
        return stored
      })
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
    })

    let payments: string[] = []
    let answers: unknown[] = []
    const walletSays = (lookup: () => unknown) =>
      bridge.listenerNwcRequest.mockImplementation(async () => lookup())

    async function proxyForward(): Promise<Forward> {
      const id = randomUUID()
      const paymentId = `proof-payment-${id}`
      await prisma.invoice.create({
        data: {
          id: `proof-invoice-${id}`,
          userId,
          amountSats: 100,
          bolt11: `lnbc-source-${id}`,
          description: 'attempt proof',
          paymentHash: sha256(id),
          purpose: 'LUD16_PAYMENT',
          status: 'PAID',
          paidAt: new Date(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000)
        }
      })
      await prisma.proxyPayment.create({
        data: {
          id: paymentId,
          invoiceId: `proof-invoice-${id}`,
          username,
          destination: 'bob@destination.example',
          feeBps: 0,
          grossAmountMsats: BigInt(100_000),
          serviceFeeMsats: BigInt(0),
          destinationAmountMsats: BigInt(100_000),
          status: 'FORWARDING',
          sourcePaidAt: new Date()
        }
      })
      return {
        async pass() {
          await prisma.proxyPayment.update({
            where: { id: paymentId },
            data: { nextRetryAt: past() }
          })
          return reconcileProxyPayments({ ids: [paymentId] })
        },
        attempts: () =>
          prisma.proxyForwardAttempt.findMany({
            where: { proxyPaymentId: paymentId },
            orderBy: { attemptNo: 'asc' }
          }),
        update: (attemptNo, data) =>
          prisma.proxyForwardAttempt.updateMany({
            where: { proxyPaymentId: paymentId, attemptNo },
            data
          })
      }
    }

    async function walletForward(): Promise<Forward> {
      const id = randomUUID()
      const walletId = `proof-wallet-${id}`
      const receiptId = `proof-receipt-${id}`
      await prisma.remoteWallet.create({
        data: {
          id: walletId,
          userId,
          name: `Proof ${id}`,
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
            create: [
              {
                position: 0,
                address: 'bob@destination.example',
                allocationBps: 10_000
              }
            ]
          }
        }
      })
      await prisma.remoteWalletReceiveAction.update({
        where: { id: action.id },
        data: {
          currentRevisionId: revision.id,
          enabled: true,
          enabledAt: past()
        }
      })
      await prisma.remoteWalletForwardReceipt.create({
        data: {
          id: receiptId,
          actionId: action.id,
          revisionId: revision.id,
          walletId,
          userId,
          eventKey: id,
          sourcePaymentHash: sha256(id),
          grossAmountMsats: BigInt(100_000),
          retainedFeeMsats: BigInt(0),
          targetAmountMsats: BigInt(100_000),
          sourceSettledAt: new Date(),
          configRevision: 1
        }
      })
      const where = { leg: { receiptId } }
      return {
        async pass() {
          await prisma.remoteWalletForwardReceipt.update({
            where: { id: receiptId },
            data: { nextRetryAt: past() }
          })
          return reconcileRemoteWalletForwarding({
            ids: [receiptId],
            walletIds: [walletId]
          })
        },
        attempts: () =>
          prisma.remoteWalletForwardAttempt.findMany({
            where,
            orderBy: { attemptNo: 'asc' }
          }),
        update: (attemptNo, data) =>
          prisma.remoteWalletForwardAttempt.updateMany({
            where: { ...where, attemptNo },
            data
          })
      }
    }

    describe.each([
      ['proxy', proxyForward],
      ['wallet forwarding', walletForward]
    ])('%s', (name, start) => {
      let forward: Forward
      beforeEach(async () => {
        answers = []
        forward = await start()
      })
      const pass = async (lookup: () => unknown) => {
        walletSays(lookup)
        const result = await forward.pass()
        expect(result.failed).toBe(0)
        return result.completed === 1
      }
      const expireInvoice = async () => {
        for (const { attemptNo } of await forward.attempts()) {
          await forward.update(attemptNo, { expiresAt: past() })
        }
      }
      const states = async () =>
        (await forward.attempts()).map(row => [row.status, row.errorCode])

      it('keeps a recorded failure through a lookup that fails', async () => {
        answers = [rejected('PAYMENT_FAILED')]
        await pass(failed())
        expect(await states()).toEqual([
          ['REJECTED', 'payment_failed_confirmed']
        ])

        await pass(unreachable)
        expect(await states()).toEqual([
          ['REJECTED', 'payment_failed_confirmed']
        ])
        expect(payments).toHaveLength(1)

        await expireInvoice()
        expect(await pass(expired)).toBe(true)
        expect(new Set(payments).size).toBe(2)
      })

      it('pays again after a recorded failure and a retry that was never sent', async () => {
        answers = [rejected('PAYMENT_FAILED'), notStarted]
        await pass(failed())
        await pass(failed())
        expect(await states()).toEqual([
          ['REJECTED', 'payment_failed_confirmed'],
          ['REJECTED', 'payment_not_dispatched']
        ])

        await expireInvoice()
        expect(await pass(expired)).toBe(true)
        expect(new Set(payments).size).toBe(2)
      })

      it('does not take the proof of a retry for the attempt before it', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('INSUFFICIENT_BALANCE')]
        await pass(notFound)
        // Not known to the wallet, so the same invoice may be paid again. For
        // wallet forwarding that is this invoice too: only the retry's own
        // answer makes the next one smaller.
        await pass(notFound)
        expect(new Set(payments).size).toBe(1)

        await expireInvoice()
        await pass(expired)
        await pass(expired)
        expect(payments).toHaveLength(2)
        expect(await states()).toEqual([
          ['UNKNOWN', 'PAYMENT_FAILED'],
          ['REJECTED', 'INSUFFICIENT_BALANCE']
        ])

        const [preimage] = [...preimages.values()].slice(-1)
        expect(
          await pass(() => ({ state: 'settled', preimage, fees_paid: 0 }))
        ).toBe(true)
        expect(payments).toHaveLength(2)
        if (name === 'wallet forwarding') {
          // An attempt left as unknown blocks the owner's changes.
          expect((await states()).map(([status]) => status)).toEqual([
            'REJECTED',
            'SUCCEEDED'
          ])
        }
      })

      it('counts a reported failure only for the attempt it is about', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
        const first = new Date(Date.now() - 10 * 60_000)
        await pass(failed())
        await forward.update(1, { createdAt: first })
        await pass(failed(first))
        await pass(failed(first))
        expect(payments).toHaveLength(2)
        expect(await states()).toEqual([
          ['REJECTED', 'payment_failed_confirmed'],
          ['UNKNOWN', 'payment_unproven']
        ])

        expect(await pass(failed(new Date()))).toBe(true)
        expect(payments).toHaveLength(3)
      })

      it('finishes when a rejected payment turns out to be settled', async () => {
        answers = [rejected('PAYMENT_FAILED')]
        expect(
          await pass(() => ({
            state: 'settled',
            preimage: [...preimages.values()].at(-1),
            fees_paid: 0
          }))
        ).toBe(true)
        expect(payments).toHaveLength(1)
        expect(await states()).toEqual([['SUCCEEDED', null]])
      })

      it('checks an attempt written off without proof before paying again', async () => {
        answers = [unknown]
        await pass(expired)
        await forward.update(1, {
          status: 'EXPIRED',
          errorCode: 'invoice_expired',
          expiresAt: past()
        })

        await pass(expired)
        expect(payments).toHaveLength(1)
        expect(await states()).toEqual([['UNKNOWN', 'payment_unproven']])

        expect(await pass(notFound)).toBe(true)
        expect(new Set(payments).size).toBe(2)
      })

      it.each([
        'payment_failed_confirmed',
        'payment_not_dispatched',
        'invoice_expired_unpaid',
        'destination_changed',
        'destination_changed_confirmed'
      ])('does not store %s when it comes from the wallet', async code => {
        answers = [rejected(code)]
        await pass(expired)
        expect(await states()).toEqual([['REJECTED', 'wallet_error']])

        await expireInvoice()
        await pass(expired)
        expect(payments).toHaveLength(1)
      })
    })
  }
)
