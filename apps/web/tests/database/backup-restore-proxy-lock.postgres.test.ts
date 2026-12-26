import { randomUUID } from 'node:crypto'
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

// The guarded URL, never whatever DATABASE_URL points at.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})

import { prisma } from '@/lib/prisma'
import type { ProxyServiceConfig } from '@/lib/generated/prisma'
import { applyBackup } from '@/lib/backup/import'
import { holdProxyConfig } from '@/lib/proxy/config'
import type { ParsedBackup } from '@/lib/backup/archive'
import { backupImportRequestSchema } from '@/lib/validation/schemas'

/** The configuration in the archive. */
const ARCHIVED = {
  id: 'default',
  enabled: true,
  feeBps: 900,
  walletId: '__lawallet_proxy__',
  nwcCiphertext: null,
  receiptNsecCiphertext: null,
  receiptPubkey: null,
  capabilities: null,
  balanceMsats: null,
  lastProbeAt: null,
  lastProbeError: null,
  lastListenerSeenAt: null,
  lastCronAt: null,
  archivedAt: null,
  archivedReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

/** A promise and the function that settles it, for stepping two sessions. */
function signal() {
  let fire!: () => void
  const fired = new Promise<void>(resolve => (fire = resolve))
  return { fire, fired }
}

describe.skipIf(!runDatabaseTests)(
  'backup restore while a proxy invoice is issued (real Postgres)',
  () => {
    const suffix = randomUUID().replaceAll('-', '')
    const userId = `bk-lock-user-${suffix}`
    let before: ProxyServiceConfig | null

    const feeBps = async () =>
      (
        await prisma.proxyServiceConfig.findUniqueOrThrow({
          where: { id: 'default' }
        })
      ).feeBps
    const restore = (body: Record<string, unknown>) =>
      applyBackup(
        {
          manifest: { categories: ['settings'] } as ParsedBackup['manifest'],
          tables: { proxyServiceConfig: [ARCHIVED] }
        },
        backupImportRequestSchema.parse(body)
      )
    /** Resolves once another session waits for a lock in this database. */
    const someoneWaits = () =>
      vi.waitFor(
        async () => {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
          `
          expect(waiting).toBeGreaterThan(0)
        },
        { timeout: 3_000, interval: 20 }
      )
    /** Runs `start` while another session issues an invoice it cannot see. */
    async function whileIssuing<T>(start: () => Promise<T>) {
      const config = await prisma.proxyServiceConfig.findUniqueOrThrow({
        where: { id: 'default' }
      })
      const locked = signal()
      const release = signal()
      const issuing = prisma.$transaction(async tx => {
        expect(await holdProxyConfig(tx, config)).toBe(true)
        await tx.proxyInvoiceIntent.create({
          data: {
            username: `bl${suffix.slice(0, 12)}`,
            userId,
            destination: 'bob@destination.example',
            feeBps: 50,
            grossAmountMsats: BigInt(100_000),
            serviceFeeMsats: BigInt(500),
            destinationAmountMsats: BigInt(99_500),
            expiresAt: new Date(Date.now() + 600_000)
          }
        })
        locked.fire()
        await release.fired
      })
      await locked.fired
      const started = start().then(
        value => ({ value, error: null }),
        (error: Error) => ({ value: null, error })
      )
      try {
        await someoneWaits()
      } finally {
        release.fire()
        await issuing
      }
      return started
    }

    beforeAll(async () => {
      before = await prisma.proxyServiceConfig.findUnique({
        where: { id: 'default' }
      })
      await prisma.user.create({ data: { id: userId, pubkey: suffix } })
    })

    beforeEach(async () => {
      await prisma.proxyInvoiceIntent.deleteMany({ where: { userId } })
      await prisma.proxyServiceConfig.deleteMany({ where: { id: 'default' } })
      await prisma.proxyServiceConfig.create({
        data: { enabled: true, feeBps: 50, nwcCiphertext: Buffer.from('nwc') }
      })
    })

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.proxyServiceConfig.deleteMany({ where: { id: 'default' } })
      if (before) {
        const { capabilities, ...data } = before
        await prisma.proxyServiceConfig.create({
          data: { ...data, capabilities: capabilities ?? undefined }
        })
      }
      await prisma.$disconnect()
    })

    it.each([true, false])(
      'waits for the invoice and then refuses to replace the configuration (atomic: %s)',
      async atomic => {
        const { error } = await whileIssuing(() =>
          restore({ mode: 'replace', atomic })
        )

        expect(error?.message).toMatch(
          /nothing was changed: \d+ LUD-16 proxy payment\(s\) are not settled yet/
        )
        expect(await feeBps()).toBe(50)
      }
    )

    it.each([true, false])(
      'waits for the invoice and then keeps the configuration in a merge (atomic: %s)',
      async atomic => {
        const { value } = await whileIssuing(() =>
          restore({
            mode: 'merge',
            atomic,
            perConflict: [
              { id: 'proxyServiceConfig:default', strategy: 'overwrite' }
            ]
          })
        )

        expect(value?.tables.proxyServiceConfig).toMatchObject({
          overwritten: 0,
          skipped: 1,
          notes: [{ reason: 'proxy-payments-unsettled' }]
        })
        expect(await feeBps()).toBe(50)
      }
    )

    it.each(['replace', 'merge'])(
      'restores the configuration when nothing is in flight (%s)',
      async mode => {
        const result = await restore({
          mode,
          perConflict: [
            { id: 'proxyServiceConfig:default', strategy: 'overwrite' }
          ]
        })

        expect(result.errors).toEqual([])
        expect(await feeBps()).toBe(900)
      }
    )
  }
)
