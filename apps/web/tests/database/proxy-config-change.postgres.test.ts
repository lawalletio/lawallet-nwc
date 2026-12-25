import { randomUUID } from 'node:crypto'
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

const {
  fetchDestinationMetadata,
  requestDestinationInvoice,
  driverForWallet,
  makeInvoice,
  listener
} = vi.hoisted(() => ({
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn(),
  driverForWallet: vi.fn(),
  makeInvoice: vi.fn(),
  listener: {
    getListenerNwcPayment: vi.fn(),
    listenerNwcPayment: vi.fn(),
    listenerNwcRequest: vi.fn()
  }
}))

// The row locks are the point, so both sides run against a real Postgres: the
// guarded URL, never whatever DATABASE_URL points at.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})
vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<typeof import('@/lib/auth/unified-auth')>()),
  authenticateWithPermission: vi.fn()
}))
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({ enabled: true }))
}))
vi.mock('@/lib/proxy/lnurl', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/lnurl')>()),
  fetchDestinationMetadata,
  requestDestinationInvoice
}))
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  ...listener
}))
vi.mock('@/lib/wallet/drivers', () => ({ driverForWallet }))
vi.mock('@/lib/proxy/vault', () => ({
  isProxyVaultConfigured: () => true,
  encryptProxySecret: (value: string) => Uint8Array.from(Buffer.from(value)),
  decryptProxySecret: (value: Uint8Array) => Buffer.from(value).toString()
}))

import { prisma } from '@/lib/prisma'
import type { ProxyServiceConfig } from '@/lib/generated/prisma'
import { PUT } from '@/app/api/settings/lud16-proxy/route'
import { holdProxyConfig, lockProxyConfig } from '@/lib/proxy/config'
import { createProxyPayRequest } from '@/lib/proxy/pay-request'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import { signedInvoice } from '@/tests/helpers/bolt11'

const OLD = 'nostr+walletconnect://old'
const NEW = 'nostr+walletconnect://new'

/** A promise and the function that settles it, for stepping two sessions. */
function signal() {
  let fire!: () => void
  const fired = new Promise<void>(resolve => (fire = resolve))
  return { fire, fired }
}

describe.skipIf(!runDatabaseTests)(
  'LUD-16 proxy configuration change while an invoice is issued (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `proxy-config-user-${suffix}`
    let before: ProxyServiceConfig | null

    const issue = () =>
      createProxyPayRequest({
        username: `pc${suffix.slice(0, 12)}`,
        userId,
        destination: 'bob@destination.example',
        blockedHosts: [],
        amountMsats: 100_000
      })
    const change = async (body: Record<string, unknown> = { nwcUri: NEW }) =>
      (
        await PUT(
          createNextRequest('/api/settings/lud16-proxy', {
            method: 'PUT',
            body
          })
        )
      ).status
    const row = () =>
      prisma.proxyServiceConfig.findUniqueOrThrow({ where: { id: 'default' } })
    const wallet = async () =>
      Buffer.from((await row()).nwcCiphertext ?? []).toString()
    const intent = {
      username: `pc${suffix.slice(0, 12)}`,
      userId,
      destination: 'bob@destination.example',
      feeBps: 50,
      grossAmountMsats: BigInt(100_000),
      serviceFeeMsats: BigInt(500),
      destinationAmountMsats: BigInt(99_500),
      expiresAt: new Date(Date.now() + 600_000)
    }
    /** Resolves once other sessions wait for a lock in this database. */
    const someoneWaits = (sessions = 1) =>
      vi.waitFor(
        async () => {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
          `
          expect(waiting).toBeGreaterThanOrEqual(sessions)
        },
        { timeout: 3_000, interval: 20 }
      )

    beforeAll(async () => {
      before = await prisma.proxyServiceConfig.findUnique({
        where: { id: 'default' }
      })
      await prisma.user.create({ data: { id: userId, pubkey: suffix } })
    })

    beforeEach(async () => {
      vi.clearAllMocks()
      await prisma.proxyServiceConfig.deleteMany()
      await prisma.proxyServiceConfig.create({
        data: {
          enabled: true,
          nwcCiphertext: Buffer.from(OLD),
          receiptNsecCiphertext: Buffer.from('cd'.repeat(32))
        }
      })
      fetchDestinationMetadata.mockResolvedValue({
        callback: 'https://destination.example/cb',
        minSendable: 1,
        maxSendable: 100_000_000,
        commentAllowed: 0,
        metadata: '[]'
      })
      driverForWallet.mockImplementation(({ config }) => ({
        driver: { makeInvoice },
        config
      }))
      makeInvoice.mockImplementation(async () => signedInvoice({ sats: 100 }))
    })

    afterEach(async () => {
      await prisma.invoice.deleteMany({ where: { userId } })
      await prisma.proxyInvoiceIntent.deleteMany({ where: { userId } })
    })

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.proxyServiceConfig.deleteMany()
      if (before) {
        const { capabilities, ...data } = before
        await prisma.proxyServiceConfig.create({
          data: { ...data, capabilities: capabilities ?? undefined }
        })
      }
      await prisma.$disconnect()
    })

    it.each([
      ['the wallet changes', { nwcUri: NEW }],
      ['the receipt signer changes', { receiptNsec: 'ab'.repeat(32) }],
      ['the proxy is turned off', { enabled: false }]
    ])('issues nothing when %s while it prepares one', async (_, body) => {
      const metadata = await fetchDestinationMetadata()
      fetchDestinationMetadata.mockImplementationOnce(async () => {
        expect(await change(body)).toBe(200)
        return metadata
      })

      await expect(issue()).rejects.toMatchObject({ statusCode: 503 })

      expect(makeInvoice).not.toHaveBeenCalled()
      expect(await prisma.proxyInvoiceIntent.count({ where: { userId } })).toBe(
        0
      )
      // The payer's next try works, with the configuration in force.
      if ((await row()).enabled) {
        await expect(issue()).resolves.toMatchObject({
          bolt11: expect.any(String)
        })
        expect(makeInvoice.mock.calls[0][0].connectionString).toBe(
          await wallet()
        )
      }
    })

    it('keeps the wallet while its invoice is being made', async () => {
      makeInvoice.mockImplementationOnce(async () => {
        expect(await change()).toBe(409)
        return signedInvoice({ sats: 100 })
      })

      await issue()

      expect(await wallet()).toBe(OLD)
      expect(await change()).toBe(409)
    })

    it('waits for a change in progress and issues nothing with the old wallet', async () => {
      const locked = signal()
      const release = signal()
      const changing = prisma.$transaction(async tx => {
        await lockProxyConfig(tx)
        locked.fire()
        await release.fired
        await tx.proxyServiceConfig.update({
          where: { id: 'default' },
          data: { nwcCiphertext: Buffer.from(NEW) }
        })
      })
      await locked.fired
      const issuing = issue().catch(error => error)
      await someoneWaits()
      release.fire()
      await changing

      expect(await issuing).toMatchObject({ statusCode: 503 })
      expect(makeInvoice).not.toHaveBeenCalled()
    })

    it('waits for an intent in progress and then refuses the change', async () => {
      const locked = signal()
      const release = signal()
      const config = await row()
      const issuing = prisma.$transaction(async tx => {
        expect(await holdProxyConfig(tx, config)).toBe(true)
        locked.fire()
        await release.fired
        await tx.proxyInvoiceIntent.create({ data: intent })
      })
      await locked.fired
      const changing = change()
      await someoneWaits()
      release.fire()
      await issuing

      expect(await changing).toBe(409)
      expect(await wallet()).toBe(OLD)
    })

    it('lets a waiting change go before the payers that come after it', async () => {
      const locked = signal()
      const release = signal()
      const config = await row()
      const first = prisma.$transaction(async tx => {
        await holdProxyConfig(tx, config)
        locked.fire()
        await release.fired
      })
      await locked.fired
      const changing = change()
      await someoneWaits()
      const next = prisma.$transaction(tx => holdProxyConfig(tx, config))
      await someoneWaits(2)
      release.fire()
      await first

      expect(await changing).toBe(200)
      expect(await next).toBe(false)
    })

    it.each(['PAID', 'EXPIRED'] as const)(
      'does not go by the old wallet for a payment whose invoice was %s',
      async status => {
        await issue()
        const { id, invoiceId } = await prisma.proxyPayment.findFirstOrThrow({
          where: { invoice: { userId } }
        })
        await prisma.invoice.update({
          where: { id: invoiceId },
          data: { status, paidAt: status === 'PAID' ? new Date() : null }
        })
        const payment = () =>
          prisma.proxyPayment.findUniqueOrThrow({
            where: { id },
            include: { invoice: true, attempts: true }
          })
        // The change has counted and found nothing open when the payment is
        // taken up again, and is stored while the old wallet is asked.
        const locked = signal()
        const release = signal()
        const changing = prisma.$transaction(async tx => {
          await lockProxyConfig(tx)
          locked.fire()
          await release.fired
          await tx.proxyServiceConfig.update({
            where: { id: 'default' },
            data: { nwcCiphertext: Buffer.from(NEW) }
          })
        })
        await locked.fired
        listener.listenerNwcRequest.mockImplementationOnce(
          async (_config, { connectionString }) => {
            expect(connectionString).toBe(OLD)
            return { state: 'settled' }
          }
        )
        const pass = reconcileProxyPayments({ ids: [id] })
        await someoneWaits()
        release.fire()
        await changing

        expect(await pass).toMatchObject({ claimed: 1, completed: 0 })
        expect(await payment()).toMatchObject({
          status: 'PENDING_INBOUND',
          sourcePaidAt: null,
          leaseOwner: null,
          invoice: { status: 'PAID' }
        })

        // The wallet configured now does not know it, so nothing leaves it.
        listener.listenerNwcRequest.mockRejectedValue(
          new DriverRemoteError('not found', { code: 'NOT_FOUND' })
        )
        await prisma.proxyPayment.update({
          where: { id },
          data: { nextRetryAt: new Date(0) }
        })
        await reconcileProxyPayments({ ids: [id] })

        expect(listener.listenerNwcRequest.mock.calls[1][1]).toMatchObject({
          connectionString: NEW
        })
        expect(await payment()).toMatchObject({
          status: 'BLOCKED',
          sourcePaidAt: null,
          lastError: expect.stringContaining('does not confirm'),
          attempts: []
        })
        expect(requestDestinationInvoice).not.toHaveBeenCalled()
        expect(listener.listenerNwcPayment).not.toHaveBeenCalled()
      }
    )

    it('keeps the wallet that has just confirmed a payment', async () => {
      await issue()
      const { id, invoiceId } = await prisma.proxyPayment.findFirstOrThrow({
        where: { invoice: { userId } }
      })
      await prisma.invoice.update({
        where: { id: invoiceId },
        data: { status: 'PAID', paidAt: new Date() }
      })
      listener.listenerNwcRequest.mockResolvedValue({ state: 'settled' })
      fetchDestinationMetadata.mockImplementationOnce(async () => {
        expect(await change()).toBe(409)
        throw new Error('the destination does not answer')
      })
      await reconcileProxyPayments({ ids: [id] })

      expect(
        await prisma.proxyPayment.findUniqueOrThrow({ where: { id } })
      ).toMatchObject({ sourcePaidAt: expect.any(Date) })
      expect(await change()).toBe(409)
      expect(await wallet()).toBe(OLD)
    })

    it('waits for another change when there is no configuration yet', async () => {
      await prisma.proxyServiceConfig.deleteMany()
      const locked = signal()
      const release = signal()
      const first = prisma.$transaction(async tx => {
        await lockProxyConfig(tx)
        locked.fire()
        await release.fired
        await tx.proxyServiceConfig.create({
          data: { enabled: true, nwcCiphertext: Buffer.from(OLD) }
        })
        await tx.proxyInvoiceIntent.create({ data: intent })
      })
      await locked.fired
      const second = change()
      await someoneWaits()
      release.fire()
      await first

      expect(await second).toBe(409)
      expect(await wallet()).toBe(OLD)
    })

    it('configures a proxy that did not exist', async () => {
      await prisma.proxyServiceConfig.deleteMany()

      expect(await change()).toBe(200)
      expect(await wallet()).toBe(NEW)
    })
  }
)
