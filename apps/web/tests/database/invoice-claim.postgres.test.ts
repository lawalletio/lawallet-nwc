import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

describe.skipIf(!runDatabaseTests)(
  'claims of a paid registration invoice against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let POST: typeof import('@/app/api/invoices/[id]/claim/route').POST
    let expireStaleInvoices: typeof import('@/lib/maintenance/expire-invoices').expireStaleInvoices
    const userId = `invoice-claim-user-${randomUUID()}`
    const pubkey = randomBytes(32).toString('hex')
    const name = () => `t${randomBytes(6).toString('hex')}`

    async function paidInvoice(username: string, expiresInMs = 600_000) {
      const preimage = randomBytes(32)
      const { id } = await prisma.invoice.create({
        data: {
          bolt11: `lnbc-${randomUUID()}`,
          paymentHash: createHash('sha256').update(preimage).digest('hex'),
          amountSats: 21,
          description: 'test',
          purpose: 'WALLET_ADDRESS',
          metadata: { username },
          userId,
          expiresAt: new Date(Date.now() + expiresInMs)
        }
      })
      return { id, preimage: preimage.toString('hex') }
    }

    const claim = async (
      invoice: { id: string; preimage: string },
      username?: string
    ) =>
      (
        await POST(
          createNextRequest(`/api/invoices/${invoice.id}/claim`, {
            method: 'POST',
            body: { preimage: invoice.preimage, username }
          }),
          createParamsPromise({ id: invoice.id })
        )
      ).status

    const owned = (names: string[]) =>
      prisma.lightningAddress.findMany({
        where: { userId, username: { in: names } }
      })

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/config', async () =>
        (await import('@/tests/helpers/module-mocks')).configMock()
      )
      vi.doMock('@/lib/logger', async () =>
        (await import('@/tests/helpers/module-mocks')).loggerMock()
      )
      vi.doMock('@/lib/auth/unified-auth', () => ({
        authenticate: vi.fn(async () => ({
          pubkey,
          role: 'USER',
          method: 'jwt'
        }))
      }))
      vi.doMock('@/lib/settings', () => ({
        getSettings: vi.fn(async () => ({ domain: 'test.com' }))
      }))
      vi.doMock('@/lib/wallet/lncurl-wallet', () => ({
        mintCourtesyLncurlWallet: vi.fn(async () => null)
      }))
      vi.doMock('@/lib/activity-log', () => ({
        logActivity: { fireAndForget: vi.fn() },
        invoiceLogMetadata: vi.fn(),
        ActivityEvent: {}
      }))
      ;({ POST } = await import('@/app/api/invoices/[id]/claim/route'))
      ;({ expireStaleInvoices } =
        await import('@/lib/maintenance/expire-invoices'))
      await prisma.user.create({ data: { id: userId, pubkey } })
      // With a primary in place every claim adds a secondary address, so only
      // the invoice itself stands between two of them.
      await prisma.lightningAddress.create({
        data: { username: name(), userId, isPrimary: true, mode: 'IDLE' }
      })
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.lightningAddress.deleteMany({ where: { userId } })
      await prisma.invoice.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    it('gives one address to claims at once with different usernames', async () => {
      const names = Array.from({ length: 6 }, name)
      const invoice = await paidInvoice(names[0])

      const statuses = await Promise.all(names.map(n => claim(invoice, n)))

      expect(statuses.sort()).toEqual([200, 409, 409, 409, 409, 409])
      const addresses = await owned(names)
      expect(addresses).toHaveLength(1)
      expect(
        await prisma.invoice.findUnique({ where: { id: invoice.id } })
      ).toMatchObject({
        status: 'PAID',
        metadata: { username: addresses[0].username }
      })
    })

    it('leaves the invoice that lost a username good for another one', async () => {
      const contested = name()
      const invoices = [
        await paidInvoice(contested),
        await paidInvoice(contested)
      ]

      const statuses = await Promise.all(invoices.map(i => claim(i)))

      expect([...statuses].sort()).toEqual([200, 409])
      const other = name()
      expect(await claim(invoices[statuses.indexOf(409)], other)).toBe(200)
      expect(await owned([contested, other])).toHaveLength(2)
    })

    it('accepts a late claim that the sweep had already expired', async () => {
      const [first, other] = [name(), name()]
      const invoice = await paidInvoice(first, -2 * 60 * 60 * 1000)
      await expireStaleInvoices()
      expect(
        await prisma.invoice.findUnique({ where: { id: invoice.id } })
      ).toMatchObject({ status: 'EXPIRED' })

      const wrong = { ...invoice, preimage: 'ab'.repeat(32) }
      expect(await claim(wrong)).toBe(400)
      expect(await claim(invoice, other)).toBe(200)
      expect(await claim(invoice, first)).toBe(409)
      expect((await owned([first, other])).map(a => a.username)).toEqual([
        other
      ])
    })
  }
)
