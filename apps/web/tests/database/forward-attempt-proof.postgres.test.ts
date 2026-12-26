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
  holdProxyWallet: async () => true,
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

import { getListenerConfig } from '@/lib/listener-config'
import { prisma } from '@/lib/prisma'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { ListenerUnavailableError } from '@/lib/wallet/drivers/listener-transport'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import * as proxyWebhook from '@/app/api/webhooks/nwc/payment-sent/proxy-forward'
import * as walletWebhook from '@/app/api/webhooks/nwc/payment-sent/remote-wallet-forward'
import { putReceiveAction } from '@/lib/remote-wallet-forwarding/service'

/** Sequences of the random run. The last ones each found a gap once. */
const SEEDS = [
  ...Array.from({ length: 40 }, (_, i) => i + 1),
  153,
  443,
  457,
  838
]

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
/** Nobody knows whether the request reached the listener. */
const lost = { ...unknown }
/** The listener has it and waits for the wallet. */
const waiting = { ...unknown, status: 'pending' }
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
const refused = () => {
  throw new DriverRemoteError('NWC wallet error (RESTRICTED): no', {
    code: 'RESTRICTED'
  })
}
const record = (state: string, at?: Date) => () => ({
  type: 'outgoing',
  state,
  ...(at ? { created_at: Math.floor(at.getTime() / 1000) } : {})
})
const failed = (at?: Date) => record('failed', at)
const pending = (at?: Date) => record('pending', at)
const expired = record('expired')
const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60 * 1000)

interface Row {
  id: string
  attemptNo: number
  status: string
  errorCode: string | null
  unpaidProof: string | null
  inDoubt: boolean
  paymentHash: string
  expiresAt: Date
}
interface Forward {
  pass(): Promise<{ completed: number; failed: number }>
  /** As when the worker that holds it takes longer than its lease. */
  expireLease(): Promise<unknown>
  /** The `payment_sent` webhook of the wallet that pays. */
  webhook(paymentHash: string): Promise<unknown>
  attempts(): Promise<Row[]>
  completed(): Promise<boolean>
  update(attemptNo: number, data: Record<string, unknown>): Promise<unknown>
}
interface WalletForward extends Forward {
  walletId: string
  /** One pass over a new receipt for the same destination. */
  another(): Promise<{ completed: number; failed: number }>
  changeDestination(): Promise<unknown>
  leg(): Promise<{ id: string; status: string }>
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
      await prisma.proxyServiceConfig.upsert({
        where: { id: 'default' },
        create: { id: 'default', walletId: 'proxy-wallet' },
        update: { walletId: 'proxy-wallet' }
      })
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
      vi.mocked(getListenerConfig).mockReset()
      vi.mocked(getListenerConfig).mockResolvedValue(listener)
      payments = []
      whileAskingForInvoice = async () => {}
      bridge.listenerNwcPayment.mockImplementation(async (_config, request) => {
        // It submits a request once, however often it is asked to.
        const known = journal.get(request.requestId)
        if (known) return known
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
        if (answer !== notStarted && answer !== lost) {
          journal.set(request.requestId, stored)
        }
        return stored
      })
      requestDestinationInvoice.mockImplementation(async ({ amountMsats }) => {
        const meanwhile = whileAskingForInvoice
        whileAskingForInvoice = async () => {}
        await meanwhile()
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

    const listener = {
      enabled: true,
      url: 'http://l'
    } as Awaited<ReturnType<typeof getListenerConfig>>
    let payments: string[] = []
    let answers: unknown[] = []
    let whileAskingForInvoice: () => Promise<unknown> = async () => {}
    const paymentSent = (walletId: string, paymentHash: string) => ({
      type: 'payment_sent' as const,
      eventKey: randomUUID(),
      walletId,
      receivedAt: new Date().toISOString(),
      payment: { paymentHash, preimage: preimages.get(paymentHash) }
    })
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
        expireLease: () =>
          prisma.proxyPayment.update({
            where: { id: paymentId },
            data: { leaseExpiresAt: past() }
          }),
        async webhook(paymentHash) {
          const event = paymentSent('proxy-wallet', paymentHash)
          const attempt = await proxyWebhook.findAttempt(event as never)
          return proxyWebhook.settleFromPaymentSent(event as never, attempt!)
        },
        completed: async () =>
          (
            await prisma.proxyPayment.findUniqueOrThrow({
              where: { id: paymentId }
            })
          ).status === 'COMPLETED',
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

    async function walletForward(): Promise<WalletForward> {
      const id = randomUUID()
      const walletId = `proof-wallet-${id}`
      const receiptId = `proof-receipt-${id}`
      await prisma.remoteWallet.create({
        data: {
          id: walletId,
          userId,
          name: `Proof ${id}`,
          type: 'NWC',
          config: { mode: 'SEND_RECEIVE' },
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
      const receive = (newId: string) =>
        prisma.remoteWalletForwardReceipt.create({
          data: {
            id: newId,
            actionId: action.id,
            revisionId: revision.id,
            walletId,
            userId,
            eventKey: newId,
            sourcePaymentHash: sha256(newId),
            grossAmountMsats: BigInt(100_000),
            retainedFeeMsats: BigInt(0),
            targetAmountMsats: BigInt(100_000),
            sourceSettledAt: new Date(),
            configRevision: 1
          }
        })
      const pass = async (id: string) => {
        await prisma.remoteWalletForwardReceipt.update({
          where: { id },
          data: { nextRetryAt: past() }
        })
        return reconcileRemoteWalletForwarding({
          ids: [id],
          walletIds: [walletId]
        })
      }
      const receiptOf = (id: string) =>
        prisma.remoteWalletForwardReceipt.findUniqueOrThrow({
          where: { id },
          include: { legs: { orderBy: { position: 'asc' } } }
        })
      await receive(receiptId)
      const where = { leg: { receiptId } }
      return {
        walletId,
        pass: () => pass(receiptId),
        async another() {
          const newId = `proof-receipt-${randomUUID()}`
          await receive(newId)
          return pass(newId)
        },
        changeDestination: () =>
          putReceiveAction(walletId, userId, {
            destinations: [
              { address: 'carol@destination.example', allocationBps: 10_000 }
            ]
          }),
        leg: () =>
          prisma.remoteWalletForwardLeg.findFirstOrThrow({
            where: { receiptId },
            orderBy: { position: 'asc' }
          }),
        async expireLease() {
          const data = { leaseExpiresAt: past() }
          await prisma.remoteWalletReceiveAction.update({
            where: { id: action.id },
            data
          })
          await prisma.remoteWalletForwardReceipt.update({
            where: { id: receiptId },
            data
          })
        },
        async webhook(paymentHash) {
          const event = paymentSent(walletId, paymentHash)
          const attempt = await walletWebhook.findAttempt(event as never)
          return walletWebhook.settleFromPaymentSent(event as never, attempt!)
        },
        completed: async () =>
          (await receiptOf(receiptId)).status === 'COMPLETED',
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
      /** Status, the wallet's code, the proof and whether it is in doubt. */
      const states = async () =>
        (await forward.attempts()).map(row => [
          row.status,
          row.errorCode,
          row.unpaidProof,
          row.inDoubt
        ])
      const hashes = () => new Set(payments).size

      it('keeps a recorded failure through a lookup that fails', async () => {
        answers = [rejected('PAYMENT_FAILED')]
        await pass(failed())
        const proven = [
          ['REJECTED', 'PAYMENT_FAILED', 'CONFIRMED_FAILED', false]
        ]
        expect(await states()).toEqual(proven)

        await pass(unreachable)
        expect(await states()).toEqual(proven)
        expect(payments).toHaveLength(1)

        await expireInvoice()
        expect(await pass(expired)).toBe(true)
        expect(hashes()).toBe(2)
      })

      it('pays again after a recorded failure and a retry that was never sent', async () => {
        answers = [rejected('PAYMENT_FAILED'), notStarted]
        await pass(failed())
        await pass(failed())
        expect(await states()).toEqual([
          ['REJECTED', 'PAYMENT_FAILED', 'CONFIRMED_FAILED', false],
          ['REJECTED', 'wallet_not_ready', 'NOT_DISPATCHED', false]
        ])

        await expireInvoice()
        expect(await pass(expired)).toBe(true)
        expect(hashes()).toBe(2)
      })

      it('holds the attempt before a retry that was never sent, and submits neither', async () => {
        answers = [rejected('PAYMENT_FAILED'), notStarted]
        await pass(failed())
        await pass(failed())

        for (let i = 0; i < 2; i++) {
          await pass(pending())
          expect(await states()).toEqual([
            ['UNKNOWN', 'PAYMENT_FAILED', 'CONFIRMED_FAILED', true],
            ['REJECTED', 'wallet_not_ready', 'NOT_DISPATCHED', false]
          ])
        }
        // Neither settles the doubt.
        await pass(refused)
        await pass(expired)
        expect(payments).toHaveLength(2)

        expect(await pass(failed())).toBe(true)
        expect(payments).toHaveLength(3)
      })

      it.each([
        ['expired', expired],
        ['still pending', pending()],
        ['refused', refused],
        ['out of reach', unreachable]
      ])(
        'holds a rejected payment at once when the lookup is %s',
        async (_answer, lookup) => {
          answers = [rejected('PAYMENT_FAILED')]
          await pass(lookup)
          expect(await states()).toEqual([
            ['UNKNOWN', 'PAYMENT_FAILED', null, true]
          ])
        }
      )

      it('does not take a refused lookup for an answer to an earlier doubt', async () => {
        answers = [rejected('PAYMENT_FAILED')]
        await pass(pending())
        await expireInvoice()
        await pass(expired)
        await pass(refused)
        await pass(unreachable)
        await pass(refused)
        expect(payments).toHaveLength(1)
        expect(requestDestinationInvoice).toHaveBeenCalledTimes(1)

        expect(await pass(notFound)).toBe(true)
        expect(hashes()).toBe(2)
      })

      it('keeps a doubt when the wallet rejects the payment without sending it', async () => {
        answers = [unknown]
        await pass(notFound)
        await pass(pending())
        // The listener learns the outcome later.
        const [{ id }] = await forward.attempts()
        expect(id).toBeTruthy()
        bridge.getListenerNwcPayment.mockResolvedValue(rejected('RESTRICTED'))
        await expireInvoice()
        await pass(expired)
        await pass(refused)
        expect(payments).toHaveLength(1)
        expect(await states()).toEqual([
          ['UNKNOWN', 'RESTRICTED', 'REJECTED_BEFORE_SENDING', true]
        ])

        expect(await pass(notFound)).toBe(true)
        expect(hashes()).toBe(2)
      })

      it('remembers on every attempt that the wallet knew no such payment', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
        await pass(notFound)
        await pass(notFound)
        const noRecord = ['REJECTED', 'PAYMENT_FAILED', 'NO_RECORD', false]
        expect(await states()).toEqual([noRecord, noRecord])
        expect(hashes()).toBe(1)

        // From now on the wallet says nothing useful about that invoice.
        await expireInvoice()
        expect(await pass(expired)).toBe(true)
        expect(hashes()).toBe(2)
      })

      it('counts a reported failure only for the attempt it is about', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
        // Submitted long after it was created, so its record is the newer one.
        const first = minutesAgo(0.5)
        await pass(failed(first))
        await forward.update(1, { createdAt: minutesAgo(40) })
        await pass(failed(first))
        await pass(failed(first))
        expect(payments).toHaveLength(2)
        expect(await states()).toEqual([
          ['REJECTED', 'PAYMENT_FAILED', 'CONFIRMED_FAILED', false],
          ['UNKNOWN', 'PAYMENT_FAILED', null, true]
        ])

        expect(await pass(failed(new Date(Date.now() + 1000)))).toBe(true)
        expect(payments).toHaveLength(3)
      })

      it('does not guess which attempt a record is about', async () => {
        answers = [rejected('INSUFFICIENT_BALANCE'), rejected('PAYMENT_FAILED')]
        await pass(expired)
        await expectSameInvoice()
        // Nothing is known of a record of the first one, so this may be it.
        walletSays(failed(new Date()))
        bridge.listenerNwcRequest.mockImplementationOnce(async () => expired())
        for (let i = 0; i < 2; i++) {
          await forward.pass()
          expect(payments).toHaveLength(2)
          expect((await states())[1]).toEqual([
            'UNKNOWN',
            'PAYMENT_FAILED',
            null,
            true
          ])
        }
      })

      it('asks about every invoice of the forward, not only the last one', async () => {
        // As earlier versions left them.
        answers = [rejected('PAYMENT_FAILED'), rejected('INSUFFICIENT_BALANCE')]
        await pass(failed())
        await expireInvoice()
        await pass(expired)
        expect(hashes()).toBe(2)
        await forward.update(1, {
          status: 'EXPIRED',
          errorCode: 'invoice_expired',
          unpaidProof: null
        })
        await forward.update(2, { unpaidProof: null })
        bridge.getListenerNwcPayment.mockResolvedValue(null)
        const [old] = await forward.attempts()
        const about = (oldAnswer: () => unknown) =>
          bridge.listenerNwcRequest.mockImplementation(
            async (_config, { params }) =>
              params.payment_hash === old.paymentHash ? oldAnswer() : notFound()
          )

        await expireInvoice()
        for (const answer of [expired, pending(), unreachable, refused]) {
          about(answer)
          await forward.pass()
          expect(payments).toHaveLength(2)
          expect((await states())[0]).toEqual([
            'UNKNOWN',
            'invoice_expired',
            null,
            true
          ])
        }

        about(record('settled'))
        await forward.pass()
        expect(payments).toHaveLength(2)

        about(() => ({
          state: 'settled',
          preimage: preimages.get(old.paymentHash)
        }))
        expect((await forward.pass()).completed).toBe(1)
        expect(payments).toHaveLength(2)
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
        expect((await states())[0][0]).toBe('SUCCEEDED')
      })

      it('does not submit again an attempt the listener may have forgotten', async () => {
        answers = [unknown]
        await pass(expired)
        await forward.update(1, {
          createdAt: minutesAgo(31 * 24 * 60),
          expiresAt: past(),
          inDoubt: false
        })
        bridge.getListenerNwcPayment.mockResolvedValue(null)
        await pass(refused)
        expect(payments).toHaveLength(1)
      })

      describe('with a retry on a new invoice that may never have been sent', () => {
        beforeEach(async () => {
          answers = [rejected('PAYMENT_FAILED'), lost]
          await pass(failed())
          await expireInvoice()
          await pass(expired)
          expect(hashes()).toBe(2)
        })

        it('completes when the webhook settles the first one', async () => {
          const [{ paymentHash }] = await forward.attempts()
          await forward.webhook(paymentHash)
          expect(await pass(expired)).toBe(true)
          expect(payments).toHaveLength(2)
        })

        it.each([
          ['a doubt about the first one is stored', expired],
          ['the wallet says that the first one is pending', pending()]
        ])('does not send it while %s', async (_when, lookup) => {
          await forward.update(1, { inDoubt: lookup === expired })
          await pass(lookup)
          await pass(refused)
          await pass(expired)
          expect(payments).toHaveLength(2)

          expect(await pass(failed())).toBe(true)
          expect(payments).toHaveLength(3)
          expect(hashes()).toBe(2)
        })

        it('does not send it again when it turns out to be settled', async () => {
          const [, { paymentHash }] = await forward.attempts()
          await pass(async () => {
            await forward.webhook(paymentHash)
            return failed()()
          })
          expect(payments).toHaveLength(2)
          await pass(refused)
          expect(await forward.completed()).toBe(true)
          expect(payments).toHaveLength(2)
        })

        it('does not send it when the first one settles at the last moment', async () => {
          const [{ paymentHash }] = await forward.attempts()
          await pass(() => forward.webhook(paymentHash).then(() => expired()))
          expect(payments).toHaveLength(2)
          await pass(refused)
          expect(await forward.completed()).toBe(true)
          expect(payments).toHaveLength(2)
        })
      })

      it('completes when an earlier attempt settles and the wallet refuses lookups', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
        await pass(failed())
        await expireInvoice()
        await pass(expired)
        const [{ paymentHash }] = await forward.attempts()
        await forward.webhook(paymentHash)
        expect(await pass(refused)).toBe(true)
        expect(payments).toHaveLength(2)
      })

      describe('when a worker takes longer than its lease', () => {
        /** Once the attempt is stored, and before it is sent. */
        const beforeSending = (meanwhile: () => Promise<unknown>) =>
          vi.mocked(getListenerConfig).mockImplementationOnce(async () => {
            await meanwhile()
            return listener
          })
        /** It has sent it, and never got to the listener. */
        const whileSending = (meanwhile: () => Promise<unknown>) =>
          bridge.listenerNwcPayment.mockImplementationOnce(async () => {
            await meanwhile()
            return notStarted
          })

        it('sends nothing, and the next one does', async () => {
          beforeSending(() => forward.expireLease())
          expect(await pass(notFound)).toBe(false)
          expect(payments).toHaveLength(0)
          expect(await pass(notFound)).toBe(true)
          expect(payments).toHaveLength(1)
        })

        it('makes no attempt', async () => {
          whileAskingForInvoice = () => forward.expireLease()
          expect(await pass(notFound)).toBe(false)
          expect(await forward.attempts()).toHaveLength(0)
        })

        it.each([
          ['before sending', beforeSending, waiting],
          ['before sending', beforeSending, lost],
          ['while sending', whileSending, waiting],
          ['while sending', whileSending, lost]
        ])(
          'does not say that an attempt was never sent, %s, when another worker sent it',
          async (_when, stall, answer) => {
            stall(async () => {
              await forward.expireLease()
              answers = [answer]
              await pass(pending())
              answers = [notStarted]
            })
            await pass(pending())
            expect((await states())[0][2]).toBeNull()
            expect(payments).toHaveLength(1)

            await expireInvoice()
            answers = []
            expect(await pass(pending())).toBe(false)
            expect(payments).toHaveLength(1)
            // Whatever was in doubt, the wallet can still put an end to it.
            expect(await pass(failed())).toBe(true)
            expect(payments).toHaveLength(2)
          }
        )
      })

      it('lets go of an expired attempt that an earlier version left open', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
        await pass(failed())
        await expireInvoice()
        await pass(failed())
        expect(payments).toHaveLength(2)
        await expireInvoice()
        await forward.update(1, { status: 'UNKNOWN', unpaidProof: null })
        expect(await pass(expired)).toBe(false)
        await forward.update(1, { inDoubt: false })
        expect(await pass(notFound)).toBe(true)
        expect(payments).toHaveLength(3)
      })

      it('believes the wallet when it has a payment that we never sent', async () => {
        answers = [notStarted]
        await pass(pending())
        expect((await states())[0].slice(2)).toEqual(['NOT_DISPATCHED', false])
        await expectSameInvoice()
        expect(await pass(pending())).toBe(false)
        await expireInvoice()
        expect(await pass(pending())).toBe(false)
        expect(payments).toHaveLength(1)
        expect(await pass(notFound)).toBe(true)
        expect(payments).toHaveLength(2)
      })

      /**
       * A wallet that answers anything at any time, also against what it said
       * before, with webhooks and a second worker in between. Whatever has been
       * learned by the time of a submission has to allow it.
       */
      it.each(SEEDS)(
        'never pays against what it has been told (seed %i)',
        async seed => {
          let state = seed * 7919
          const random = (below: number) => {
            state = (state * 1103515245 + 12345) % 2147483648
            return Math.floor((state / 2147483648) * below)
          }
          const pick = <T>(options: T[]) => options[random(options.length)]
          /** Hashes the wallet last called pending, or settled for good. */
          const told = new Map<string, 'pending' | 'settled'>()
          const violations: string[] = []
          let nested = false
          const sent = new Set<string>()

          const settle = async () => {
            if (sent.size === 0) return
            const paymentHash = pick([...sent])
            told.set(paymentHash, 'settled')
            await forward.webhook(paymentHash)
          }
          const interrupt = async () => {
            if (nested || random(6) > 0) return
            nested = true
            await pick([
              settle,
              async () => {
                await forward.expireLease()
                await forward.pass()
              },
              async () => {
                if (!('changeDestination' in forward)) return
                await forward.expireLease()
                await (forward as WalletForward)
                  .changeDestination()
                  .catch(() => {})
              }
            ])()
            nested = false
          }

          const submit = bridge.listenerNwcPayment.getMockImplementation()!
          bridge.listenerNwcPayment.mockImplementation(
            async (config, request) => {
              if (told.size > 0) {
                violations.push(`${payments.length}: ${[...told.values()]}`)
              }
              // It takes so long that another worker goes on without it.
              const before = payments.length
              if (!nested && random(4) === 0) {
                nested = true
                await forward.expireLease()
                if (random(2) === 0) await expireInvoice()
                await forward.pass()
                nested = false
              }
              const { expiresAt } = (await forward.attempts()).find(
                row => row.paymentHash === request.paymentHash
              )!
              if (expiresAt <= new Date()) {
                return { ...rejected('PAYMENT_FAILED') }
              }
              if (
                payments.slice(before).some(other => other !== request.invoice)
              ) {
                violations.push(`${payments.length}: overtaken`)
              }
              if (answers[0] !== notStarted) sent.add(request.paymentHash)
              const result = await submit(config, request)
              if (result.ok) told.set(request.paymentHash, 'settled')
              return result
            }
          )
          bridge.listenerNwcRequest.mockImplementation(
            async (_config, { params }) => {
              const hash = params.payment_hash
              const nothing = [notFound, refused, unreachable]
              const answer = pick(
                sent.has(hash)
                  ? [
                      ...nothing,
                      failed(),
                      failed(new Date()),
                      expired,
                      pending()
                    ]
                  : nothing
              )
              await interrupt()
              if (told.get(hash) !== 'settled') {
                const says = await Promise.resolve()
                  .then(answer)
                  .catch(() => null)
                if (says?.state === 'pending') told.set(hash, 'pending')
                if (says?.state === 'failed' || answer === notFound) {
                  told.delete(hash)
                }
              }
              return answer()
            }
          )

          vi.mocked(getListenerConfig).mockImplementation(async () => {
            await interrupt()
            return listener
          })

          for (let step = 0; step < 12; step++) {
            answers = [
              pick([
                rejected('PAYMENT_FAILED'),
                rejected('PAYMENT_FAILED'),
                rejected('QUOTA_EXCEEDED'),
                notStarted,
                lost,
                lost,
                unknown,
                paid
              ])
            ]
            whileAskingForInvoice = interrupt
            if (random(3) === 0) await expireInvoice()
            await forward.pass()
            if (random(10) === 0) await settle()
          }
          expect(violations).toEqual([])

          // Nothing waits for ever once the wallet knows of no payment.
          answers = []
          nested = true
          walletSays(notFound)
          let completed = told.size > 0
          for (let i = 0; i < 4 && !completed; i++) {
            await expireInvoice()
            completed = (await forward.pass()).completed > 0
          }
          expect(completed).toBe(true)
        }
      )

      it('keeps a doubt that arrives after another worker removed it', async () => {
        answers = [rejected('PAYMENT_FAILED'), rejected('QUOTA_EXCEEDED')]
        await pass(pending())
        await expireInvoice()
        bridge.listenerNwcRequest
          .mockImplementation(async () => failed()())
          .mockImplementationOnce(async () => {
            await forward.expireLease()
            await forward.pass()
            return pending()()
          })
        await forward.pass()
        expect(hashes()).toBe(2)
        expect((await states())[0].slice(2)).toEqual(['CONFIRMED_FAILED', true])

        await pass(pending())
        expect(payments).toHaveLength(2)
        expect(await pass(notFound)).toBe(true)
        expect(payments).toHaveLength(3)
      })

      it.each(['destination_changed', 'NOT_SENT', 'not-sent'])(
        'does not take %s from the wallet for one of our own codes',
        async code => {
          answers = [rejected(code)]
          await pass(expired)
          expect(await states()).toEqual([
            ['UNKNOWN', 'wallet_error', null, true]
          ])
        }
      )

      describe('while the destination is asked for a new invoice', () => {
        beforeEach(async () => {
          answers = [rejected('PAYMENT_FAILED')]
          await pass(failed())
          await expireInvoice()
        })

        it('does not pay when a slower worker learns that the last one may settle', async () => {
          const asked = Promise.withResolvers<void>()
          const answered = Promise.withResolvers<void>()
          bridge.listenerNwcRequest
            .mockImplementation(async () => expired())
            .mockImplementationOnce(async () => {
              asked.resolve()
              await answered.promise
              return pending()()
            })
          const slow = forward.pass()
          await asked.promise
          await forward.expireLease()
          whileAskingForInvoice = () => {
            answered.resolve()
            return slow
          }
          await forward.pass()
          expect(requestDestinationInvoice).toHaveBeenCalledTimes(2)
          expect(payments).toHaveLength(1)
          expect((await states())[0].slice(2)).toEqual([
            'CONFIRMED_FAILED',
            true
          ])
        })

        it('does not pay when a doubt is stored in the meantime', async () => {
          whileAskingForInvoice = () => forward.update(1, { inDoubt: true })
          await pass(expired)
          expect(payments).toHaveLength(1)
          expect(await forward.attempts()).toHaveLength(1)
        })

        it('pays once when another worker gets there first', async () => {
          whileAskingForInvoice = async () => {
            await forward.expireLease()
            expect((await forward.pass()).completed).toBe(1)
          }
          walletSays(expired)
          await forward.pass()
          expect(payments).toHaveLength(2)
          expect((await states()).map(([status]) => status)).toEqual([
            'EXPIRED',
            'SUCCEEDED'
          ])
        })

        it('completes without paying when the webhook settles the last one', async () => {
          const [{ paymentHash }] = await forward.attempts()
          whileAskingForInvoice = () => forward.webhook(paymentHash)
          expect(await pass(expired)).toBe(true)
          expect(payments).toHaveLength(1)
          expect((await states())[0][0]).toBe('SUCCEEDED')
        })
      })

      it('completes when the webhook settles an attempt that was held', async () => {
        answers = [rejected('PAYMENT_FAILED')]
        await pass(expired)
        const [{ paymentHash }] = await forward.attempts()
        await forward.webhook(paymentHash)
        expect(await pass(unreachable)).toBe(true)
        expect(payments).toHaveLength(1)
      })

      /** The retry of a live invoice; a smaller one is asked for otherwise. */
      async function expectSameInvoice() {
        if (name === 'proxy') return
        await prisma.remoteWalletForwardAttempt.updateMany({
          where: { id: (await forward.attempts())[0].id },
          data: { errorCode: 'QUOTA_EXCEEDED' }
        })
      }
    })

    it('completes only what a payment covered when it settles late', async () => {
      const forward = await walletForward()
      answers = [rejected('PAYMENT_FAILED'), rejected('PAYMENT_FAILED')]
      walletSays(failed())
      await forward.pass()
      const { id: anchorId } = await forward.leg()
      await prisma.remoteWalletForwardAttempt.updateMany({
        where: { legId: anchorId },
        data: { expiresAt: past() }
      })
      await forward.another()
      const batch = { where: { batchAnchorId: anchorId } }
      expect(await prisma.remoteWalletForwardLeg.count(batch)).toBe(2)

      // As left by a version that kept no proof.
      await forward.update(1, { status: 'EXPIRED', unpaidProof: null })
      const [{ paymentHash }] = await forward.attempts()
      bridge.listenerNwcRequest.mockImplementation(async (_config, request) =>
        request.params.payment_hash === paymentHash
          ? {
              type: 'outgoing',
              state: 'settled',
              preimage: preimages.get(paymentHash)
            }
          : failed()()
      )
      expect(await forward.pass()).toMatchObject({ completed: 1 })
      expect((await forward.leg()).status).toBe('SUCCEEDED')
      const legs = await prisma.remoteWalletForwardLeg.findMany(batch)
      expect(legs.map(leg => leg.status).sort()).toEqual([
        'REJECTED',
        'SUCCEEDED'
      ])

      // The rest is still owed, and goes out with the next payment.
      expect(await forward.another()).toMatchObject({ completed: 1 })
      expect(
        await prisma.remoteWalletForwardLeg.count({
          where: {
            receipt: { walletId: forward.walletId },
            status: 'SUCCEEDED',
            residual: false
          }
        })
      ).toBe(3)
      expect(payments).toHaveLength(3)
    })

    it('has an invoice of its own: one already used by another wallet is refused', async () => {
      const one = await walletForward()
      const other = await walletForward()
      const getInvoice = requestDestinationInvoice.getMockImplementation()!
      const invoice = getInvoice({ amountMsats: BigInt(100_000) })
      requestDestinationInvoice.mockImplementation(() => invoice)
      answers = [rejected('PAYMENT_FAILED')]
      walletSays(expired)
      await one.pass()
      const before = await one.attempts()
      expect(before[0]).toMatchObject({ status: 'UNKNOWN', inDoubt: true })

      walletSays(failed())
      await other.pass()
      expect(await other.attempts()).toEqual([])
      expect(await one.attempts()).toEqual(before)
      expect(payments).toHaveLength(1)
    })

    describe('the owner of a wallet and a held payment', () => {
      let forward: WalletForward
      beforeEach(async () => {
        forward = await walletForward()
        answers = [rejected('PAYMENT_FAILED')]
      })

      it('cannot change the destination', async () => {
        walletSays(expired)
        await forward.pass()
        expect((await forward.leg()).status).toBe('UNKNOWN')
        await expect(forward.changeDestination()).rejects.toThrow(
          'unknown outcome'
        )

        // Nor before a pass has looked at an attempt that was closed earlier.
        await forward.update(1, { status: 'EXPIRED', inDoubt: false })
        await expect(forward.changeDestination()).rejects.toThrow(
          'unknown outcome'
        )
      })

      it('can change it once the payment is ruled out', async () => {
        walletSays(failed())
        await forward.pass()
        await forward.changeDestination()
        expect((await forward.leg()).status).toBe('SUPERSEDED')
      })

      it('keeps the change when a slower worker comes back afterwards', async () => {
        walletSays(failed())
        await forward.pass()
        await forward.update(1, { expiresAt: past() })
        bridge.listenerNwcRequest.mockImplementationOnce(async () => {
          await forward.expireLease()
          await forward.changeDestination()
          return failed()()
        })
        await forward.pass()
        expect((await forward.leg()).status).toBe('SUPERSEDED')

        await forward.pass()
        await forward.pass()
        expect(payments).toHaveLength(2)
      })

      it('holds the money that did reach the earlier destination', async () => {
        walletSays(failed())
        await forward.pass()
        await forward.changeDestination()
        const [{ paymentHash }] = await forward.attempts()
        await forward.webhook(paymentHash)
        for (let i = 0; i < 2; i++) await forward.pass()
        expect(payments).toHaveLength(1)

        // Only that receipt: the next one goes to the new destination.
        expect((await forward.another()).completed).toBe(1)
        expect(payments).toHaveLength(2)
      })

      it('waits while a payment to the earlier destination is in doubt', async () => {
        walletSays(failed())
        await forward.pass()
        await forward.changeDestination()
        await forward.update(1, { status: 'UNKNOWN', inDoubt: true })
        walletSays(pending())
        await forward.pass()
        await forward.pass()
        expect(payments).toHaveLength(1)

        walletSays(failed())
        expect((await forward.pass()).completed).toBe(1)
        expect(payments).toHaveLength(2)
      })

      it('does not send a retry when the earlier destination gets paid', async () => {
        walletSays(failed())
        await forward.pass()
        await forward.changeDestination()
        answers = [lost]
        await forward.pass()
        const [first] = payments
        await forward.webhook(first.replace('lnbc-', ''))
        await forward.pass()
        expect(payments).toHaveLength(2)
      })

      it('still has the next receipts forwarded', async () => {
        walletSays(failed())
        await forward.pass()
        answers = [notStarted]
        await forward.pass()
        // The retry was never sent; the attempt before it is what waits.
        walletSays(pending())
        await forward.pass()
        expect((await forward.leg()).status).toBe('UNKNOWN')

        expect((await forward.another()).completed).toBe(1)
        expect(payments).toHaveLength(3)

        walletSays(failed())
        expect((await forward.pass()).completed).toBe(1)
        expect(payments).toHaveLength(4)
      })
    })
  }
)
