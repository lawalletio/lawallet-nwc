import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { accountLookupFrom } from '@/tests/helpers/account-lookup'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const mocks = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }))

vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return mocks.db
  }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))

/** Marks this run's rows: the tables are shared with the other tier tests. */
const tag = `acct${randomUUID().replace(/-/g, '').slice(0, 12)}`
const hex = (n: number) => `${tag}${String(n).padStart(4, '0')}`.padEnd(64, '0')

const PRIMARY = hex(1)
const SECONDARY = hex(2)
const UNLINKED = hex(3)
const UNKNOWN = hex(4)

describe.skipIf(!runDatabaseTests)(
  'resolveAccountByPubkey against PostgreSQL',
  () => {
    const admin = randomUUID()
    const legacy = randomUUID()

    beforeAll(async () => {
      mocks.db = createPrismaClient(databaseUrl!)
      // An admin with two linked pubkeys, and a user that has no identity row
      // at all (created before the NostrIdentity backfill).
      await mocks.db.user.create({
        data: {
          id: admin,
          pubkey: PRIMARY,
          role: 'ADMIN',
          nostrIdentities: {
            create: [
              { pubkey: PRIMARY, isPrimary: true },
              { pubkey: SECONDARY }
            ]
          }
        }
      })
      await mocks.db.user.create({ data: { id: legacy, pubkey: UNLINKED } })
    })

    afterAll(async () => {
      await mocks.db.user.deleteMany({ where: { id: { in: [admin, legacy] } } })
      await mocks.db.$disconnect()
    })

    async function resolve(pubkey: string) {
      const { resolveAccountByPubkey } = await import('@/lib/auth/account')
      return resolveAccountByPubkey(pubkey)
    }

    it('resolves a primary pubkey to its account', async () => {
      expect(await resolve(PRIMARY)).toEqual({
        id: admin,
        primaryPubkey: PRIMARY,
        authPubkey: PRIMARY,
        role: 'ADMIN'
      })
    })

    it('resolves a secondary pubkey to the account, presenting the primary', async () => {
      expect(await resolve(SECONDARY)).toEqual({
        id: admin,
        primaryPubkey: PRIMARY,
        authPubkey: SECONDARY,
        role: 'ADMIN'
      })
    })

    it('falls back to User.pubkey when there is no identity row', async () => {
      expect(await resolve(UNLINKED)).toEqual({
        id: legacy,
        primaryPubkey: UNLINKED,
        authPubkey: UNLINKED,
        role: 'USER'
      })
    })

    it('answers null for a pubkey nobody owns', async () => {
      expect(await resolve(UNKNOWN)).toBeNull()
    })

    it('lets the linked identity win over a User.pubkey match', async () => {
      // The legacy user's own pubkey gets linked to the admin account: the
      // identity decides, the stale `User.pubkey` does not.
      await mocks.db.nostrIdentity.create({
        data: { pubkey: UNLINKED, userId: admin }
      })
      try {
        expect(await resolve(UNLINKED)).toMatchObject({
          id: admin,
          primaryPubkey: PRIMARY,
          authPubkey: UNLINKED
        })
      } finally {
        await mocks.db.nostrIdentity.delete({ where: { pubkey: UNLINKED } })
      }
    })

    it('agrees with the two model reads the unit-test fake answers from', async () => {
      const fake = accountLookupFrom(
        mocks.db as unknown as Parameters<typeof accountLookupFrom>[0]
      )
      for (const pubkey of [PRIMARY, SECONDARY, UNLINKED, UNKNOWN]) {
        const [row] = (await fake(['FROM "NostrIdentity" i'], pubkey)) as {
          id: string
          pubkey: string
          role: string
        }[]
        const real = await resolve(pubkey)
        expect(real?.id).toBe(row?.id)
        expect(real?.primaryPubkey).toBe(row?.pubkey)
        expect(real?.role).toBe(row?.role)
      }
    })
  }
)
