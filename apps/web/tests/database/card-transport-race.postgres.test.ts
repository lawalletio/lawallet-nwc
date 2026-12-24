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

// Two callbacks for the same tap race for one row, so the payment action, the
// driver and the listener submit are the real ones on the real Postgres. Only
// the network (`fetch`) and the SDK client are stubbed.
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
  'a card callback repeated while the first one is still submitting (real Postgres)',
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
     * A listener the first POST never reaches (it fails once `release` fires)
     * and that accepts any later one.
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

    it('leaves the payment to the listener once the repeat submitted it', async () => {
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

    it('does not submit the repeat once the first one went direct', async () => {
      const listener = stubListener()

      const first = callback()
      await listener.firstPost.fired
      // The repeat has read the attempt as LISTENER and is asking the journal.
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
  }
)
