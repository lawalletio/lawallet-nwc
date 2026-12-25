import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { lud16AddressFrom } from '@/tests/helpers/account-lookup'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const mocks = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }))

vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return mocks.db
  }
}))

/** Marks this run's rows: the tables are shared with the other tier tests. */
const tag = `lud${randomUUID().replace(/-/g, '').slice(0, 12)}`
const BOUND = `${tag}bound`
const ALIAS = `${tag}alias`

describe.skipIf(!runDatabaseTests)(
  'loadLud16Address against PostgreSQL',
  () => {
    let db: PrismaClient
    const owner = randomUUID()
    const plain = randomUUID()

    beforeAll(async () => {
      db = mocks.db = createPrismaClient(databaseUrl!)
      await db.user.create({
        data: {
          id: owner,
          pubkey: `${tag}1`.padEnd(64, '0'),
          allowVouchers: true
        }
      })
      await db.user.create({
        data: { id: plain, pubkey: `${tag}2`.padEnd(64, '0') }
      })
      const wallet = await db.remoteWallet.create({
        data: {
          userId: owner,
          name: 'Main',
          type: 'NWC',
          status: 'DISABLED',
          config: { connectionString: 'nostr+walletconnect://main' }
        }
      })
      // A second wallet of the same owner that the address is NOT bound to.
      await db.remoteWallet.create({
        data: { userId: owner, name: 'Other', type: 'NWC', config: {} }
      })
      await db.lightningAddress.create({
        data: {
          username: BOUND,
          userId: owner,
          isPrimary: true,
          mode: 'CUSTOM_NWC',
          remoteWalletId: wallet.id,
          usdtPolygonAddress: '0x' + 'a'.repeat(40)
        }
      })
      await db.lightningAddress.create({
        data: {
          username: ALIAS,
          userId: plain,
          mode: 'ALIAS',
          redirect: 'bob@example.com'
        }
      })
    })

    afterAll(async () => {
      await db.user.deleteMany({ where: { id: { in: [owner, plain] } } })
      await db.$disconnect()
    })

    /** What both routes read before. */
    async function viaPrisma(username: string) {
      const address = await db.lightningAddress.findUnique({
        where: { username },
        include: {
          remoteWallet: {
            select: { id: true, type: true, config: true, status: true }
          },
          user: { select: { id: true, pubkey: true, allowVouchers: true } }
        }
      })
      return (
        address && {
          username: address.username,
          mode: address.mode,
          redirect: address.redirect,
          isPrimary: address.isPrimary,
          usdtPolygonAddress: address.usdtPolygonAddress,
          remoteWallet: address.remoteWallet,
          user: address.user
        }
      )
    }

    async function load(username: string) {
      const mod = await import('@/app/api/lud16/[username]/load-address')
      return mod.loadLud16Address(username)
    }

    it('reads an address with the wallet it is bound to and its owner', async () => {
      const address = await load(BOUND)

      expect(address).toEqual(await viaPrisma(BOUND))
      expect(address).toMatchObject({
        username: BOUND,
        mode: 'CUSTOM_NWC',
        redirect: null,
        isPrimary: true,
        usdtPolygonAddress: '0x' + 'a'.repeat(40),
        remoteWallet: {
          type: 'NWC',
          status: 'DISABLED',
          config: { connectionString: 'nostr+walletconnect://main' }
        },
        user: { id: owner, allowVouchers: true }
      })
    })

    it('reads an address with no wallet', async () => {
      const address = await load(ALIAS)

      expect(address).toEqual(await viaPrisma(ALIAS))
      expect(address).toMatchObject({
        mode: 'ALIAS',
        redirect: 'bob@example.com',
        isPrimary: false,
        usdtPolygonAddress: null,
        remoteWallet: null,
        user: { id: plain, allowVouchers: false }
      })
    })

    it('answers null for a name nobody holds', async () => {
      expect(await load(`${tag}nobody`)).toBeNull()
    })

    it('agrees with the model read the unit-test fake answers from', async () => {
      for (const username of [BOUND, ALIAS, `${tag}nobody`]) {
        const real = await load(username)
        mocks.db = {
          $queryRaw: lud16AddressFrom(db as never)
        } as unknown as PrismaClient
        try {
          expect(await load(username)).toEqual(real)
        } finally {
          mocks.db = db
        }
      }
    })
  }
)
