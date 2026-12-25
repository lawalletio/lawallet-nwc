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
import { NextRequest } from 'next/server'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The payment action, the driver and the listener submit are the real ones on
// the real Postgres. Only the network (`fetch`) and the SDK client are stubbed.
const mocks = vi.hoisted(() => ({
  decode: vi.fn(),
  payInvoice: vi.fn()
}))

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
vi.mock('light-bolt11-decoder', () => ({ decode: mocks.decode }))
vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  nwcWalletCanSend: vi.fn(async () => true)
}))
vi.mock('@/lib/card-payments/balance-probe', () => ({
  probeCardBalanceMsats: vi.fn(async () => null)
}))
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({
  getServerNwcClient: vi.fn(async () => ({ payInvoice: mocks.payInvoice })),
  isNip47WalletError: vi.fn(async () => false)
}))
// Only the readiness probe is stubbed; the submit and the GET are the real ones.
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  prepareListenerPaymentFastPath: vi.fn(async () => true),
  resolveListenerBridge: vi.fn(async () => ({
    enabled: true,
    url: 'http://listener.internal:4100',
    secret: 's'.repeat(32),
    webhookSecret: 'w'.repeat(32),
    requestTimeoutMs: 9_000,
    urlSource: 'settings',
    secretSource: 'settings',
    enabledSource: 'settings'
  }))
}))
vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: vi.fn() }
}))

import { prisma } from '@/lib/prisma'
import { resetListenerPaymentCircuit } from '@/lib/wallet/drivers/listener-transport'
import { isNip47WalletError } from '@/lib/wallet/drivers/nwc-client-cache'
import pay, {
  type CardPaymentActionCard
} from '@/app/api/cards/[id]/scan/cb/actions/pay'

function signal() {
  let fire!: () => void
  const fired = new Promise<void>(resolve => (fire = resolve))
  return { fire, fired }
}

describe.skipIf(!runDatabaseTests)(
  'a card payment attempt keeps one transport (real Postgres)',
  () => {
    const suffix = randomUUID()
    const cardId = `race-card-${suffix}`
    const designId = `race-design-${suffix}`
    const cid = randomUUID().replaceAll('-', '').slice(0, 14)
    const card = {
      id: cardId,
      ntag424Cid: cid,
      remoteWallet: {
        id: `race-wallet-${suffix}`,
        type: 'NWC',
        status: 'ACTIVE',
        config: {
          connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
          mode: 'SEND_RECEIVE'
        }
      },
      user: null
    } as unknown as CardPaymentActionCard

    beforeAll(async () => {
      await prisma.cardDesign.create({
        data: {
          id: designId,
          imageUrl: 'https://example.test/card.png',
          description: 'Card transport race'
        }
      })
      await prisma.ntag424.create({
        data: {
          cid,
          k0: '00'.repeat(16),
          k1: '11'.repeat(16),
          k2: '22'.repeat(16),
          k3: '33'.repeat(16),
          k4: '44'.repeat(16),
          ctr: 0
        }
      })
      await prisma.card.create({
        data: { id: cardId, designId, ntag424Cid: cid }
      })
      await prisma.user.create({
        data: {
          id: `race-user-${suffix}`,
          pubkey: (randomUUID() + randomUUID()).replaceAll('-', ''),
          remoteWallets: {
            create: {
              id: `race-wallet-${suffix}`,
              name: 'Test',
              type: 'NWC',
              config: {}
            }
          }
        }
      })
    })

    beforeEach(async () => {
      vi.clearAllMocks()
      // Each test makes the first POST fail, which opens it.
      resetListenerPaymentCircuit()
      await prisma.cardPaymentAttempt.deleteMany({ where: { cardId } })
      await prisma.ntag424.update({ where: { cid }, data: { ctr: 0 } })
      mocks.payInvoice.mockResolvedValue({
        preimage: newInvoice(),
        fees_paid: 0
      })
    })

    // A new invoice per payment: direct ones are cached by request id.
    function newInvoice() {
      const preimage = createHash('sha256').update(randomUUID()).digest('hex')
      const paymentHash = createHash('sha256')
        .update(Buffer.from(preimage, 'hex'))
        .digest('hex')
      mocks.decode.mockReturnValue({
        sections: [
          { name: 'amount', value: '1000' },
          { name: 'payment_hash', value: paymentHash },
          { name: 'timestamp', value: Math.floor(Date.now() / 1000) }
        ],
        expiry: 3_600
      })
      return preimage
    }

    afterAll(async () => {
      vi.unstubAllGlobals()
      await prisma.cardPaymentAttempt.deleteMany({ where: { cardId } })
      await prisma.card.deleteMany({ where: { id: cardId } })
      await prisma.ntag424.deleteMany({ where: { cid } })
      await prisma.cardDesign.deleteMany({ where: { id: designId } })
      await prisma.user.deleteMany({ where: { id: `race-user-${suffix}` } })
      await prisma.$disconnect()
    })

    const callback = async (counter = 1) => {
      const response = await pay(
        new NextRequest(
          `http://localhost/api/cards/${cardId}/scan/cb?pr=lnbc-race-${suffix}`
        ),
        card,
        counter
      )
      return (await response.json()) as { status: string }
    }
    const attempt = () =>
      prisma.cardPaymentAttempt.findFirstOrThrow({ where: { cardId } })

    /**
     * The first POST gets no connection once `release` fires; later ones are
     * accepted. The journal has no row for the request.
     */
    function stubListener() {
      const firstPost = signal()
      const release = signal()
      const journalRead = signal()
      const answerJournal = signal()
      const accepted: string[] = []
      let posts = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: URL, init?: RequestInit) => {
          if (init?.method !== 'POST') {
            journalRead.fire()
            await answerJournal.fired
            return new Response('{}', { status: 404 })
          }
          if (++posts === 1) {
            firstPost.fire()
            await release.fired
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('getaddrinfo'), {
                code: 'EAI_AGAIN'
              })
            })
          }
          const { requestId } = JSON.parse(String(init.body))
          accepted.push(requestId)
          return Response.json({ ok: false, status: 'pending', requestId })
        })
      )
      return { firstPost, release, journalRead, answerJournal, accepted }
    }

    it('stays with the listener after a repeated callback', async () => {
      const listener = stubListener()
      listener.answerJournal.fire()

      const first = callback()
      await listener.firstPost.fired
      await callback()
      expect(listener.accepted).toHaveLength(1)

      listener.release.fire()
      expect(await first).toMatchObject({ status: 'ERROR' })

      expect(mocks.payInvoice).not.toHaveBeenCalled()
      expect(await attempt()).toMatchObject({
        status: 'UNKNOWN',
        transport: 'LISTENER'
      })
    }, 20_000)

    it('does not free the card when the wallet would refuse the direct payment', async () => {
      const listener = stubListener()
      listener.answerJournal.fire()
      mocks.payInvoice.mockRejectedValue(
        Object.assign(new Error('quota'), { code: 'QUOTA_EXCEEDED' })
      )
      vi.mocked(isNip47WalletError).mockResolvedValueOnce(true)

      const first = callback()
      await listener.firstPost.fired
      await callback()
      listener.release.fire()
      await first

      // The listener is still paying, so the next tap has to wait.
      newInvoice()
      expect(await callback(2)).toMatchObject({
        status: 'ERROR',
        reason: 'A previous card payment is still being resolved'
      })
      expect(await prisma.cardPaymentAttempt.count({ where: { cardId } })).toBe(
        1
      )
      expect(await attempt()).toMatchObject({
        status: 'UNKNOWN',
        transport: 'LISTENER'
      })
    }, 20_000)

    it('stays direct after a repeated callback', async () => {
      const listener = stubListener()

      const first = callback()
      await listener.firstPost.fired
      const repeat = callback()
      await listener.journalRead.fired
      listener.release.fire()
      expect(await first).toEqual({ status: 'OK' })
      // The repeat runs on another instance, where the circuit never opened.
      resetListenerPaymentCircuit()
      listener.answerJournal.fire()
      expect(await repeat).toEqual({ status: 'OK' })

      expect(listener.accepted).toEqual([])
      expect(mocks.payInvoice).toHaveBeenCalledOnce()
      expect(await attempt()).toMatchObject({
        status: 'SUCCEEDED',
        transport: 'DIRECT'
      })
    }, 20_000)

    /** The listener could not start the payment, and its journal says so. */
    const notStarted = (requestId: string) =>
      Response.json(
        {
          ok: false,
          status: 'not_started',
          requestId,
          error: { code: 'wallet_not_ready', message: 'Wallet not connected' }
        },
        { status: 503 }
      )
    const requestIdOf = (url: URL, init?: RequestInit): string =>
      init?.method === 'POST'
        ? JSON.parse(String(init.body)).requestId
        : String(url).split('/').at(-1)!

    it('closes a payment the listener never started: both callbacks got that answer', async () => {
      const posts = [signal(), signal()]
      const release = signal()
      let posted = 0
      let journaled = false
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            posts[posted++].fire()
            await release.fired
            journaled = true
          } else if (!journaled) {
            return new Response('{}', { status: 404 })
          }
          return notStarted(requestIdOf(url, init))
        })
      )

      const first = callback()
      await posts[0].fired
      const repeat = callback()
      await posts[1].fired
      release.fire()
      expect(await first).toMatchObject({ status: 'ERROR' })
      expect(await repeat).toMatchObject({ status: 'ERROR' })

      expect(await callback()).toMatchObject({
        status: 'ERROR',
        reason: 'Payment was not sent'
      })
      expect(mocks.payInvoice).not.toHaveBeenCalled()
      expect(await attempt()).toMatchObject({
        status: 'REJECTED',
        transport: 'LISTENER',
        errorCode: 'NOT_STARTED'
      })
    }, 20_000)

    it('closes a payment the listener never started: the repeat reads it first', async () => {
      const firstPost = signal()
      const release = signal()
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            firstPost.fire()
            await release.fired
          }
          return notStarted(requestIdOf(url, init))
        })
      )

      const first = callback()
      await firstPost.fired
      expect(await callback()).toMatchObject({
        status: 'ERROR',
        reason: 'Payment was not sent'
      })
      release.fire()
      expect(await first).toMatchObject({ status: 'ERROR' })

      expect(mocks.payInvoice).not.toHaveBeenCalled()
      expect(await attempt()).toMatchObject({
        status: 'REJECTED',
        transport: 'LISTENER',
        errorCode: 'NOT_STARTED'
      })
    }, 20_000)

    it('does not close a payment that is already direct', async () => {
      const journalRead = signal()
      const answerJournal = signal()
      const firstPost = signal()
      const release = signal()
      const paying = signal()
      const settle = signal()
      const settled = await mocks.payInvoice()
      mocks.payInvoice.mockClear()
      mocks.payInvoice.mockImplementation(async () => {
        paying.fire()
        await settle.fired
        return settled
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            firstPost.fire()
            await release.fired
          } else {
            journalRead.fire()
            await answerJournal.fired
          }
          return notStarted(requestIdOf(url, init))
        })
      )

      const first = callback()
      await firstPost.fired
      const repeat = callback()
      await journalRead.fired
      release.fire()
      await paying.fired
      answerJournal.fire()

      expect(await repeat).toMatchObject({ status: 'ERROR' })
      expect(await attempt()).toMatchObject({
        status: 'PENDING',
        transport: 'DIRECT'
      })
      settle.fire()
      expect(await first).toEqual({ status: 'OK' })
      expect(mocks.payInvoice).toHaveBeenCalledOnce()
      expect(await attempt()).toMatchObject({
        status: 'SUCCEEDED',
        transport: 'DIRECT'
      })
    }, 20_000)

    it('frees the card when the submit got lost and the listener never saw it', async () => {
      const { sections } = mocks.decode()
      const amountAndHash = sections.slice(0, 2)
      const invoiceExpiredFor = (seconds: number) =>
        mocks.decode.mockReturnValue({
          sections: [
            ...amountAndHash,
            {
              name: 'timestamp',
              value: Math.floor(Date.now() / 1000) - 3_600 - seconds
            }
          ],
          expiry: 3_600
        })
      let journal = () => new Response('Not found', { status: 404 })
      const posts: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: URL, init?: RequestInit) => {
          if (init?.method !== 'POST') return journal()
          posts.push(String(init.body))
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' })
          })
        })
      )
      await callback()
      expect(await attempt()).toMatchObject({ status: 'UNKNOWN' })

      // Another service's 404, then the listener's own, too soon.
      invoiceExpiredFor(600)
      await callback()
      const { requestId } = await attempt()
      journal = () =>
        Response.json(
          {
            ok: false,
            status: 'unknown',
            requestId,
            error: { code: 'request_not_found', message: 'not found' }
          },
          { status: 404 }
        )
      invoiceExpiredFor(60)
      await callback()
      expect(await attempt()).toMatchObject({ status: 'UNKNOWN' })

      invoiceExpiredFor(600)
      expect(await callback()).toMatchObject({
        status: 'ERROR',
        reason: 'Payment was not sent'
      })
      expect(await attempt()).toMatchObject({
        status: 'REJECTED',
        transport: 'LISTENER',
        errorCode: 'NOT_STARTED'
      })
      expect(posts).toHaveLength(1)
      expect(mocks.payInvoice).not.toHaveBeenCalled()
    }, 20_000)

    it('does not close a payment when the listener cannot be reached', async () => {
      const failure = (code: string) =>
        new TypeError('fetch failed', {
          cause: Object.assign(new Error(code), { code })
        })
      // Accepted, then the connection dropped: the outcome is not known.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw failure('ECONNRESET')
        })
      )
      await callback()

      // Now there is no connection at all, for the read and for the submit.
      resetListenerPaymentCircuit()
      const unreachable = vi.fn(async () => {
        throw failure('ECONNREFUSED')
      })
      vi.stubGlobal('fetch', unreachable)
      expect(await callback()).toMatchObject({ status: 'ERROR' })

      expect(unreachable).toHaveBeenCalledTimes(2)
      expect(mocks.payInvoice).not.toHaveBeenCalled()
      expect(await attempt()).toMatchObject({
        status: 'UNKNOWN',
        transport: 'LISTENER'
      })
    }, 20_000)
  }
)
