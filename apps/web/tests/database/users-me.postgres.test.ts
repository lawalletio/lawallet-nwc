import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { meFrom } from '@/tests/helpers/account-lookup'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const mocks = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }))

vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return mocks.db
  }
}))
vi.mock('@/lib/config', () => ({ getConfig: () => ({ logLevel: 'silent' }) }))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

/** Marks this run's rows: the tables are shared with the other tier tests. */
const tag = `me${randomUUID().replace(/-/g, '').slice(0, 12)}`
const hex = (n: number) => `${tag}${String(n).padStart(4, '0')}`.padEnd(64, '0')

describe.skipIf(!runDatabaseTests)('loadMe against PostgreSQL', () => {
  let db: PrismaClient
  const full = randomUUID()
  const bare = randomUUID()
  const unbound = randomUUID()
  const other = randomUUID()

  beforeAll(async () => {
    db = mocks.db = createPrismaClient(databaseUrl!)
    for (const [id, n] of [
      [full, 1],
      [bare, 2],
      [unbound, 3],
      [other, 4]
    ] as const) {
      await db.user.create({ data: { id, pubkey: hex(n) } })
    }
    await db.user.update({
      where: { id: full },
      data: {
        currencyPrefs: { active: ['SAT', 'USD'], selected: 'USD' },
        cardRecoveryEnabled: false,
        cardBalanceShared: false
      }
    })

    // `full`: a primary address bound to a wallet, a second address bound to
    // another wallet, and three recoveries: an old open one, the latest open
    // one, and a newer one already dismissed.
    const wallet = await db.remoteWallet.create({
      data: {
        userId: full,
        name: 'Main',
        type: 'NWC',
        custody: 'BACKEND',
        config: { connectionString: 'nostr+walletconnect://main' }
      }
    })
    const spare = await db.remoteWallet.create({
      data: { userId: full, name: 'Spare', type: 'NWC', config: {} }
    })
    await db.lightningAddress.create({
      data: {
        username: `${tag}spare`,
        userId: full,
        mode: 'CUSTOM_NWC',
        remoteWalletId: spare.id
      }
    })
    await db.lightningAddress.create({
      data: {
        username: `${tag}main`,
        userId: full,
        isPrimary: true,
        mode: 'CUSTOM_NWC',
        remoteWalletId: wallet.id
      }
    })
    const recovery = (day: number, dismissed: boolean, title: string) =>
      db.accountRecovery.create({
        data: {
          fromUserId: full,
          cardId: 'card',
          tokenId: 'token',
          createdAt: new Date(Date.UTC(2026, 9, day)),
          noticeDismissedAt: dismissed ? new Date() : null,
          summary: {
            lightningAddresses: ['alice'],
            cards: [{ id: 'c1' }],
            remoteWallets: [{ id: 'w1' }, { id: 'w2' }],
            recoveredWith: { cardId: 'c1', title }
          }
        }
      })
    await recovery(1, false, 'Old card')
    await recovery(5, false, 'Latest open card')
    await recovery(9, true, 'Dismissed card')
    // Somebody else's open notice must never leak into another account.
    await db.accountRecovery.create({
      data: { fromUserId: other, cardId: 'c', tokenId: 't', summary: {} }
    })

    // `unbound`: a primary alias address with no wallet.
    await db.lightningAddress.create({
      data: {
        username: `${tag}alias`,
        userId: unbound,
        isPrimary: true,
        mode: 'ALIAS',
        redirect: 'bob@example.com'
      }
    })
  })

  afterAll(async () => {
    const ids = [full, bare, unbound, other]
    await db.accountRecovery.deleteMany({ where: { fromUserId: { in: ids } } })
    await db.user.deleteMany({ where: { id: { in: ids } } })
    await db.$disconnect()
  })

  /** What the route read before: a nested include plus the notice read. */
  async function viaPrisma(userId: string) {
    const { getAccountTransferNotice } = await import('@/lib/account/recover')
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        lightningAddresses: {
          where: { isPrimary: true },
          take: 1,
          include: { remoteWallet: true }
        }
      }
    })
    if (!user) return null
    const address = user.lightningAddresses[0]
    const wallet = address?.remoteWallet
    return {
      id: user.id,
      currencyPrefs: user.currencyPrefs,
      cardRecoveryEnabled: user.cardRecoveryEnabled,
      cardBalanceShared: user.cardBalanceShared,
      primaryAddress: address
        ? {
            username: address.username,
            mode: address.mode,
            redirect: address.redirect,
            remoteWalletId: address.remoteWalletId,
            remoteWallet: wallet
              ? {
                  id: wallet.id,
                  type: wallet.type,
                  status: wallet.status,
                  config: wallet.config,
                  custody: wallet.custody,
                  updatedAt: wallet.updatedAt
                }
              : null
          }
        : null,
      transferNotice: await getAccountTransferNotice(userId)
    }
  }

  async function loadMe(userId: string) {
    const mod = await import('@/app/api/users/me/load-me')
    return mod.loadMe(userId)
  }

  it('reads the primary address, its wallet and the latest open notice', async () => {
    const me = await loadMe(full)

    expect(me).toEqual(await viaPrisma(full))
    expect(me).toMatchObject({
      currencyPrefs: { active: ['SAT', 'USD'], selected: 'USD' },
      cardRecoveryEnabled: false,
      cardBalanceShared: false,
      primaryAddress: {
        username: `${tag}main`,
        mode: 'CUSTOM_NWC',
        remoteWallet: {
          type: 'NWC',
          status: 'ACTIVE',
          custody: 'BACKEND',
          config: { connectionString: 'nostr+walletconnect://main' }
        }
      },
      transferNotice: {
        transferredAt: '2026-10-05T00:00:00.000Z',
        cardTitle: 'Latest open card',
        lightningAddresses: ['alice'],
        cards: 1,
        remoteWallets: 2
      }
    })
    expect(me!.primaryAddress!.remoteWallet!.updatedAt).toBeInstanceOf(Date)
  })

  it('reads an account with no address and no notice', async () => {
    const me = await loadMe(bare)

    expect(me).toEqual(await viaPrisma(bare))
    expect(me).toMatchObject({
      id: bare,
      currencyPrefs: null,
      cardRecoveryEnabled: true,
      cardBalanceShared: true,
      primaryAddress: null,
      transferNotice: null
    })
  })

  it('reads a primary address that has no wallet', async () => {
    const me = await loadMe(unbound)

    expect(me).toEqual(await viaPrisma(unbound))
    expect(me!.primaryAddress).toEqual({
      username: `${tag}alias`,
      mode: 'ALIAS',
      redirect: 'bob@example.com',
      remoteWalletId: null,
      remoteWallet: null
    })
  })

  it('answers null for an account that does not exist', async () => {
    expect(await loadMe(randomUUID())).toBeNull()
  })

  it('agrees with the model reads the unit-test fake answers from', async () => {
    for (const id of [full, bare, unbound, randomUUID()]) {
      const real = await loadMe(id)
      mocks.db = { $queryRaw: meFrom(db as never) } as unknown as PrismaClient
      try {
        expect(await loadMe(id)).toEqual(real)
      } finally {
        mocks.db = db
      }
    }
  })
})
