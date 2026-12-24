import { createHash, createHmac, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const SECRET = 'listener-shared-secret-0123456789abcdef!'

// Row locks are the whole point here and a mocked Prisma has none, so both
// handlers run against the real Postgres. Only the seams that would leave the
// database are stubbed: auth, the LNURL lookup, the listener's shared secret
// and the reconcile the webhook schedules after it answers.
const { authenticate, fetchDestinationMetadata } = vi.hoisted(() => ({
  authenticate: vi.fn(),
  fetchDestinationMetadata: vi.fn()
}))

// The handlers import the shared `@/lib/prisma` client, which connects to
// DATABASE_URL. Bind it to the guarded URL instead, so neither they nor this
// file can write anywhere but a disposable `_test` / `_e2e` database, whatever
// DATABASE_URL points at. Skipped runs never touch the placeholder.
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

vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<typeof import('@/lib/auth/unified-auth')>()),
  authenticate
}))

vi.mock('@/lib/proxy/lnurl', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/lnurl')>()),
  fetchDestinationMetadata
}))

vi.mock('@/lib/proxy/reconcile', () => ({ reconcileProxyPayments: vi.fn() }))

vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({
    enabled: true,
    url: null,
    secret: SECRET,
    requestTimeoutMs: 10000
  }))
}))

vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: vi.fn() }
}))

import { prisma } from '@/lib/prisma'
import { POST as recover } from '@/app/api/wallet/addresses/[username]/invoices/[invoiceId]/forwarding/route'
import { POST as webhook } from '@/app/api/webhooks/nwc/route'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const sha256 = (input: string | Buffer) =>
  createHash('sha256').update(input).digest('hex')

/** A promise and the function that settles it, for stepping two sessions. */
function signal() {
  let fire!: () => void
  const fired = new Promise<void>(resolve => (fire = resolve))
  return { fire, fired }
}

describe.skipIf(!runDatabaseTests)(
  'LUD-16 proxy destination change against concurrent writers (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `repoint-user-${suffix}`
    const pubkey = sha256(`pubkey-${suffix}`)
    const username = `rp${suffix.slice(0, 12)}`
    let proxyWalletId: string
    let proxyConfigBefore: {
      walletId: string
      lastListenerSeenAt: Date | null
      updatedAt: Date
    } | null

    beforeAll(async () => {
      authenticate.mockResolvedValue({
        pubkey,
        role: 'USER' as never,
        method: 'jwt' as never
      })
      fetchDestinationMetadata.mockResolvedValue({
        callback: 'https://new.example.org/.well-known/lnurlp/bob',
        minSendable: 1,
        maxSendable: 100_000_000,
        commentAllowed: 0,
        metadata: '[]'
      })

      await prisma.user.create({ data: { id: userId, pubkey } })
      await prisma.lightningAddress.create({
        data: { username, userId, isPrimary: true, mode: 'IDLE' }
      })
      // The webhook only settles attempts paid from the proxy's own wallet,
      // and stamps `lastListenerSeenAt` on that wallet's config row. An
      // existing singleton is used as it is and put back in `afterAll`.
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
      await prisma.lightningAddress.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      if (proxyConfigBefore) {
        // Raw, so `updatedAt` goes back too instead of being bumped again.
        await prisma.$executeRaw`
          UPDATE "ProxyServiceConfig"
             SET "lastListenerSeenAt" = ${proxyConfigBefore.lastListenerSeenAt},
                 "updatedAt" = ${proxyConfigBefore.updatedAt}
           WHERE "id" = 'default'
        `
      } else {
        await prisma.proxyServiceConfig.deleteMany({ where: { id: 'default' } })
      }
      await prisma.$disconnect()
    })

    /** A BLOCKED settlement, due for a retry, whose last attempt was REJECTED. */
    async function blockedPayment() {
      const id = randomUUID()
      const preimage = sha256(`preimage-${id}`)
      const invoiceId = `repoint-invoice-${id}`
      const paymentId = `repoint-payment-${id}`
      const attemptId = `repoint-attempt-${id}`
      await prisma.invoice.create({
        data: {
          id: invoiceId,
          userId,
          amountSats: 10,
          bolt11: `lnbc-source-${id}`,
          description: 'destination change lock order',
          paymentHash: sha256(`source-${id}`),
          purpose: 'LUD16_PAYMENT',
          status: 'PAID',
          paidAt: new Date(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000)
        }
      })
      await prisma.proxyPayment.create({
        data: {
          id: paymentId,
          invoiceId,
          username,
          destination: 'alice@old.example.com',
          feeBps: 50,
          grossAmountMsats: BigInt(10_000),
          serviceFeeMsats: BigInt(50),
          destinationAmountMsats: BigInt(9_950),
          status: 'BLOCKED',
          sourcePaidAt: new Date(),
          nextRetryAt: new Date(Date.now() - 60_000),
          lastError: 'Destination rejected the payment'
        }
      })
      await prisma.proxyForwardAttempt.create({
        data: {
          id: attemptId,
          proxyPaymentId: paymentId,
          attemptNo: 1,
          bolt11: `lnbc-destination-${id}`,
          paymentHash: sha256(Buffer.from(preimage, 'hex')),
          amountMsats: BigInt(9_950),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          requestId: `repoint-request-${id}`,
          status: 'REJECTED',
          errorCode: 'payment_failed',
          resolvedAt: new Date()
        }
      })
      return { invoiceId, paymentId, attemptId, preimage }
    }

    type Seeded = Awaited<ReturnType<typeof blockedPayment>>

    function changeDestination({ invoiceId }: Seeded) {
      return recover(
        createNextRequest(
          `/api/wallet/addresses/${username}/invoices/${invoiceId}/forwarding`,
          {
            method: 'POST',
            body: {
              action: 'change_destination',
              destination: 'bob@new.example.org'
            }
          }
        ),
        createParamsPromise({ username, invoiceId })
      )
    }

    /** The listener reporting that the rejected attempt settled after all. */
    async function paymentSent({ attemptId, preimage }: Seeded) {
      const attempt = await prisma.proxyForwardAttempt.findUniqueOrThrow({
        where: { id: attemptId }
      })
      const body = JSON.stringify({
        type: 'payment_sent',
        eventKey: `repoint-event-${attemptId}`,
        walletId: proxyWalletId,
        receivedAt: Date.now(),
        payment: {
          paymentHash: attempt.paymentHash,
          preimage,
          amountMsats: 9_950,
          feesPaidMsats: 0,
          settledAt: Math.floor(Date.now() / 1000),
          transaction: { amount: 9_950 }
        }
      })
      const timestamp = String(Date.now())
      return webhook(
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
    }

    /** Resolves once some session is queued on a row lock in `table`. */
    async function waitUntilBlockedOn(table: string) {
      await vi.waitFor(
        async () => {
          const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
            SELECT count(*)::int AS "waiting"
              FROM pg_stat_activity
             WHERE datname = current_database()
               AND wait_event_type = 'Lock'
               AND query LIKE ${`%"${table}"%`}
          `
          expect(waiting).toBeGreaterThan(0)
        },
        { timeout: 5_000, interval: 25 }
      )
    }

    const state = ({ paymentId, attemptId }: Seeded) =>
      Promise.all([
        prisma.proxyPayment.findUniqueOrThrow({ where: { id: paymentId } }),
        prisma.proxyForwardAttempt.findUniqueOrThrow({
          where: { id: attemptId }
        })
      ])

    it('webhook: waits for the payment row before it touches the attempt', async () => {
      const seeded = await blockedPayment()
      const locked = signal()
      const proceed = signal()

      // The destination change's write, in its lock order, paused after the
      // payment row is locked.
      const repoint = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`
            SELECT 1 FROM "ProxyPayment"
             WHERE "id" = ${seeded.paymentId} FOR UPDATE
          `
          locked.fire()
          await proceed.fired
          // Attempt first, payment second would have the webhook holding
          // this row by now, and the two transactions waiting on each other.
          await tx.$queryRaw`
            SELECT 1 FROM "ProxyForwardAttempt"
             WHERE "id" = ${seeded.attemptId} FOR UPDATE NOWAIT
          `
          await tx.proxyForwardAttempt.update({
            where: { id: seeded.attemptId },
            data: { errorCode: 'destination_changed' }
          })
          await tx.proxyPayment.update({
            where: { id: seeded.paymentId },
            data: { destination: 'bob@new.example.org' }
          })
        },
        { timeout: 15_000 }
      )
      await locked.fired

      const settled = paymentSent(seeded)
      await waitUntilBlockedOn('ProxyPayment')
      proceed.fire()
      await repoint

      const response = await settled
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        settlementIds: [seeded.paymentId]
      })
      // Both writes landed: the settlement is recorded and the reconciler is
      // woken to finish the payment from it.
      const [payment, attempt] = await state(seeded)
      expect(attempt).toMatchObject({
        status: 'SUCCEEDED',
        preimage: seeded.preimage,
        errorCode: null
      })
      expect(payment).toMatchObject({
        status: 'FORWARDING',
        destination: 'bob@new.example.org'
      })
    })

    it('re-point: holds the payment row while it writes, so a claim skips it', async () => {
      const seeded = await blockedPayment()
      // What `claimDuePayments` asks of each candidate row.
      const claimable = () =>
        prisma.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "ProxyPayment"
           WHERE "id" = ${seeded.paymentId}
             AND "status" = 'BLOCKED'::"ProxyPaymentStatus"
             AND "nextRetryAt" <= CURRENT_TIMESTAMP
             AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < CURRENT_TIMESTAMP)
             FOR UPDATE SKIP LOCKED
        `
      expect(await claimable()).toEqual([{ id: seeded.paymentId }])

      // Hold the attempt row so the route stops at its attempt update, with
      // the payment row already locked.
      const locked = signal()
      const proceed = signal()
      const holder = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`
            SELECT 1 FROM "ProxyForwardAttempt"
             WHERE "id" = ${seeded.attemptId} FOR UPDATE
          `
          locked.fire()
          await proceed.fired
        },
        { timeout: 15_000 }
      )
      await locked.fired

      const response = changeDestination(seeded)
      await waitUntilBlockedOn('ProxyForwardAttempt')
      expect(await claimable()).toEqual([])
      proceed.fire()
      await holder

      expect((await response).status).toBe(200)
      const [payment, attempt] = await state(seeded)
      expect(payment).toMatchObject({
        status: 'BLOCKED',
        destination: 'bob@new.example.org'
      })
      expect(attempt).toMatchObject({
        status: 'REJECTED',
        errorCode: 'destination_changed'
      })
    })

    it('re-point: refuses once the settlement webhook has landed', async () => {
      const seeded = await blockedPayment()
      expect((await paymentSent(seeded)).status).toBe(200)

      const response = await changeDestination(seeded)

      expect(response.status).toBe(409)
      expect(JSON.stringify(await response.json())).toContain(
        'Only blocked forwarding can be recovered'
      )
      const [payment, attempt] = await state(seeded)
      expect(payment).toMatchObject({
        status: 'FORWARDING',
        destination: 'alice@old.example.com'
      })
      expect(attempt.status).toBe('SUCCEEDED')
    })

    /** A lease written the way the claim writes it: on the database's clock. */
    const lease = (paymentId: string, offset: string) =>
      prisma.$executeRaw`
        UPDATE "ProxyPayment"
           SET "leaseOwner" = 'worker-1',
               "leaseExpiresAt" = CURRENT_TIMESTAMP + ${offset}::interval
         WHERE "id" = ${paymentId}
      `

    it('re-point: refuses under a live lease and leaves every row as it was', async () => {
      const seeded = await blockedPayment()
      await lease(seeded.paymentId, '5 minutes')
      const before = await state(seeded)

      const response = await changeDestination(seeded)

      expect(response.status).toBe(409)
      expect(JSON.stringify(await response.json())).toContain(
        'Forwarding is being retried'
      )
      expect(await state(seeded)).toEqual(before)
    })

    it('re-point: goes ahead past an expired lease without clearing it', async () => {
      const seeded = await blockedPayment()
      await lease(seeded.paymentId, '-1 second')
      const [{ leaseExpiresAt }] = await state(seeded)

      expect((await changeDestination(seeded)).status).toBe(200)

      const [payment, attempt] = await state(seeded)
      expect(payment).toMatchObject({
        destination: 'bob@new.example.org',
        leaseOwner: 'worker-1',
        leaseExpiresAt
      })
      expect(attempt.errorCode).toBe('destination_changed')
    })
  }
)
