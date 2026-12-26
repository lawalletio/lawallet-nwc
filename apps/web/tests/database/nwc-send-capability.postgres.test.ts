import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// Only the relay is fake. The repair statement runs against real jsonb.
const mocks = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  getInfo: vi.fn()
}))

vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return mocks.db
  }
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({
  getServerNwcClient: async () => ({ getInfo: mocks.getInfo })
}))

describe.skipIf(!runDatabaseTests)('NWC send capability repair', () => {
  const userId = randomUUID()
  const walletId = randomUUID()
  const otherWalletId = randomUUID()

  beforeAll(async () => {
    // A session that is not on UTC, as a server's default may not be: the
    // statement must still stamp `updatedAt` the way Prisma does, in UTC.
    const url = new URL(databaseUrl!)
    url.searchParams.set('options', '-c TimeZone=Asia/Tokyo')
    mocks.db = createPrismaClient(url.toString())
    await mocks.db.user.create({
      data: { id: userId, pubkey: randomUUID().replace(/-/g, '').repeat(2) }
    })
  })

  afterAll(async () => {
    await mocks.db.user.delete({ where: { id: userId } })
    await mocks.db.$disconnect()
  })

  it('sets only the mode key, keeping a connection string rotated since it was read', async () => {
    const stale = new Date('2026-01-01T00:00:00Z')
    await mocks.db.remoteWallet.createMany({
      data: [
        {
          id: walletId,
          userId,
          name: 'repaired',
          type: 'NWC',
          // What the row holds by the time the repair lands: the owner
          // rotated the connection after the caller read its copy.
          config: {
            connectionString: 'lwrw1:rotated',
            mode: 'RECEIVE',
            relay: 'wss://relay.example'
          },
          updatedAt: stale
        },
        {
          id: otherWalletId,
          userId,
          name: 'untouched',
          type: 'NWC',
          config: { connectionString: 'lwrw1:other', mode: 'RECEIVE' },
          updatedAt: stale
        }
      ]
    })
    mocks.getInfo.mockResolvedValue({ methods: ['get_info', 'pay_invoice'] })

    const { nwcWalletCanSend } =
      await import('@/lib/wallet/nwc-send-capability')
    const canSend = await nwcWalletCanSend({
      userId: 'user-1',
      walletId,
      // The caller's copy, read before the rotation.
      config: {
        connectionString: 'nostr+walletconnect://before-rotation',
        mode: 'RECEIVE'
      }
    })

    expect(canSend).toBe(true)
    const [repaired, other] = await Promise.all([
      mocks.db.remoteWallet.findUniqueOrThrow({ where: { id: walletId } }),
      mocks.db.remoteWallet.findUniqueOrThrow({ where: { id: otherWalletId } })
    ])
    expect(repaired.config).toEqual({
      connectionString: 'lwrw1:rotated',
      mode: 'SEND_RECEIVE',
      relay: 'wss://relay.example'
    })
    expect(Math.abs(repaired.updatedAt.getTime() - Date.now())).toBeLessThan(
      60_000
    )
    expect(other.config).toEqual({
      connectionString: 'lwrw1:other',
      mode: 'RECEIVE'
    })
    expect(other.updatedAt).toEqual(stale)
  })
})
