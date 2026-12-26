import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nip19 } from 'nostr-tools'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, parsedBackup, row } from '@/tests/helpers/backup-db'

// What these tests protect: a restore must never half-apply, overwrite a live
// row nobody asked it to, or drop a row without saying so. Every test asserts
// on what the tables hold afterwards and on what the report claims.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    nwcVault: {
      secret: 'test-nwc-vault-secret-0123456789abcdef',
      enabled: true
    }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/settings')>()),
  invalidateHotSettingsCache: vi.fn()
}))

import { applyBackup } from '@/lib/backup/import'
import { invalidateHotSettingsCache } from '@/lib/settings'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import { decryptProxySecret } from '@/lib/proxy/vault'
import {
  backupImportRequestSchema,
  type BackupImportRequest
} from '@/lib/validation/schemas'

type Strategy = BackupImportRequest['perConflict'][number]['strategy']

/** Restore options as the route parses them: merge, skip, atomic by default. */
function options(
  over: Partial<BackupImportRequest> = {},
  perConflict: Record<string, Strategy> = {}
): BackupImportRequest {
  return backupImportRequestSchema.parse({
    ...over,
    perConflict: Object.entries(perConflict).map(([id, strategy]) => ({
      id,
      strategy
    }))
  })
}

const PROXY_NWC = `nostr+walletconnect://${'c'.repeat(64)}?relay=wss%3A%2F%2Frelay.test&secret=${'d'.repeat(64)}`

const byKey = (rows: Record<string, unknown>[], key: string) =>
  Object.fromEntries(rows.map(r => [r[key], r]))

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(invalidateHotSettingsCache).mockClear()
})

describe('applyBackup — rows the archive should not contain', () => {
  it('never writes a row that fails its schema and reports it as failed, by position', async () => {
    const db = backupDb()

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [
          row.setting('domain', 'example.com'),
          { ...row.setting('broken', 'x'), value: 42 }
        ]
      }),
      options()
    )

    expect(db.rows.settings.map(r => r.name)).toEqual(['domain'])
    expect(result.tables.settings).toMatchObject({
      imported: 1,
      failed: 1,
      notes: [{ id: 'row-1', reason: 'invalid-row' }]
    })
    expect(result.hadErrors).toBe(true)
  })

  it('does not restore a table whose category the manifest does not declare', async () => {
    const db = backupDb()

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [row.setting('domain', 'example.com')],
        users: [row.user('u1')]
      }),
      options()
    )

    expect(db.rows.users).toEqual([])
    expect(result.tables.users).toBeUndefined()
    expect(result.hadErrors).toBe(false)
  })
})

describe('applyBackup merge — what a clash does to the live row', () => {
  it('keeps the live row when nothing was chosen for the clash (default: skip)', async () => {
    const db = backupDb({ settings: [row.setting('title', 'Live')] })

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [row.setting('title', 'Backup')]
      }),
      options()
    )

    expect(db.rows.settings).toEqual([row.setting('title', 'Live')])
    expect(result.tables.settings).toMatchObject({ skipped: 1, overwritten: 0 })
    expect(result.hadErrors).toBe(false)
  })

  it('replaces only the live rows whose clash was resolved with overwrite', async () => {
    const db = backupDb({
      settings: [
        row.setting('title', 'Live'),
        row.setting('domain', 'live.test')
      ]
    })

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [
          row.setting('title', 'Backup'),
          row.setting('domain', 'backup.test')
        ]
      }),
      options({}, { 'settings:title': 'overwrite' })
    )

    const stored = byKey(db.rows.settings, 'name')
    expect(stored.title.value).toBe('Backup')
    expect(stored.domain.value).toBe('live.test')
    expect(result.tables.settings).toMatchObject({ overwritten: 1, skipped: 1 })
  })

  it('applies defaultStrategy=overwrite to every clash, except one explicitly set to skip', async () => {
    const db = backupDb({
      settings: [
        row.setting('title', 'Live'),
        row.setting('domain', 'live.test')
      ]
    })

    await applyBackup(
      parsedBackup(['settings'], {
        settings: [
          row.setting('title', 'Backup'),
          row.setting('domain', 'backup.test')
        ]
      }),
      options({ defaultStrategy: 'overwrite' }, { 'settings:domain': 'skip' })
    )

    const stored = byKey(db.rows.settings, 'name')
    expect(stored.title.value).toBe('Backup')
    expect(stored.domain.value).toBe('live.test')
  })

  it('falls back to the default (skip) when the chosen strategy is not allowed for that clash', async () => {
    const db = backupDb({ settings: [row.setting('title', 'Live')] })

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [row.setting('title', 'Backup')]
      }),
      options({}, { 'settings:title': 'rename' })
    )

    expect(db.rows.settings).toEqual([row.setting('title', 'Live')])
    expect(result.tables.settings).toMatchObject({ skipped: 1, renamed: 0 })
  })

  it('issues no write for a row that is already identical here', async () => {
    const db = backupDb({ settings: [row.setting('title', 'Same')] })

    const result = await applyBackup(
      parsedBackup(['settings'], { settings: [row.setting('title', 'Same')] }),
      options({ defaultStrategy: 'overwrite' })
    )

    expect(db.writes).toEqual([])
    expect(result.tables.settings).toMatchObject({ skipped: 1, overwritten: 0 })
  })

  it('renames a clashing lightning address instead of taking over the live one, and repoints only its owner’s card', async () => {
    const db = backupDb({
      users: [row.user('u1'), row.user('u2')],
      cardDesigns: [row.cardDesign('d1')],
      lightningAddresses: [row.lightningAddress('bob', 'u2')]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [row.lightningAddress('bob', 'u1')],
        cards: [
          row.card('c-u1', 'd1', { userId: 'u1', username: 'bob' }),
          row.card('c-u2', 'd1', { userId: 'u2', username: 'bob' })
        ]
      }),
      options({}, { 'lightningAddresses:bob': 'rename' })
    )

    const addresses = byKey(db.rows.lightningAddresses, 'username')
    expect(addresses.bob.userId).toBe('u2')
    expect(addresses['bob-1'].userId).toBe('u1')
    const cards = byKey(db.rows.cards, 'id')
    expect(cards['c-u1'].username).toBe('bob-1')
    expect(cards['c-u2'].username).toBe('bob')
    expect(result.tables.lightningAddresses).toMatchObject({
      renamed: 1,
      overwritten: 0
    })
  })

  it('takes the next free suffix when the first renamed username is taken too', async () => {
    const db = backupDb({
      users: [row.user('u1'), row.user('u2')],
      lightningAddresses: [
        row.lightningAddress('bob', 'u2'),
        row.lightningAddress('bob-1', 'u2')
      ]
    })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [row.lightningAddress('bob', 'u1')]
      }),
      options({}, { 'lightningAddresses:bob': 'rename' })
    )

    expect(db.rows.lightningAddresses.map(r => r.username)).toEqual([
      'bob',
      'bob-1',
      'bob-2'
    ])
  })

  it('repoints each card to the copy of its own address when one account brings two copies', async () => {
    const db = backupDb({
      users: [row.user('u1'), row.user('u2')],
      cardDesigns: [row.cardDesign('d1')],
      lightningAddresses: [
        row.lightningAddress('alice', 'u2'),
        row.lightningAddress('bob', 'u2')
      ]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('alice', 'u1'),
          row.lightningAddress('bob', 'u1')
        ],
        cards: [
          row.card('c-alice', 'd1', { userId: 'u1', username: 'alice' }),
          row.card('c-bob', 'd1', { userId: 'u1', username: 'bob' })
        ]
      }),
      options(
        {},
        {
          'lightningAddresses:alice': 'rename',
          'lightningAddresses:bob': 'rename'
        }
      )
    )

    expect(byKey(db.rows.cards, 'id')).toMatchObject({
      'c-alice': { username: 'alice-1' },
      'c-bob': { username: 'bob-1' }
    })
    expect(result.tables.lightningAddresses).toMatchObject({ renamed: 2 })
  })

  it('does not make a renamed address primary when its owner already has one here', async () => {
    const db = backupDb({
      users: [row.user('u1'), row.user('u2')],
      lightningAddresses: [
        row.lightningAddress('bob', 'u2'),
        row.lightningAddress('alice', 'u1', { isPrimary: true })
      ]
    })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('bob', 'u1', { isPrimary: true })
        ]
      }),
      options({}, { 'lightningAddresses:bob': 'rename' })
    )

    const addresses = byKey(db.rows.lightningAddresses, 'username')
    expect(addresses.alice.isPrimary).toBe(true)
    expect(addresses['bob-1'].isPrimary).toBe(false)
  })

  it('imports a wallet under a suffixed name when the account already uses that name, if rename was chosen', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w-live', 'u1', { name: 'main' })]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [row.remoteWallet('w-backup', 'u1', { name: 'main' })]
      }),
      options({}, { 'remoteWallets:w-backup': 'rename' })
    )

    expect(byKey(db.rows.remoteWallets, 'id')).toMatchObject({
      'w-live': { name: 'main' },
      'w-backup': { name: 'main-1' }
    })
    expect(result.tables.remoteWallets).toMatchObject({ renamed: 1 })
  })

  it('does not import a wallet with a taken name unless rename was chosen', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w-live', 'u1', { name: 'main' })]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [row.remoteWallet('w-backup', 'u1', { name: 'main' })]
      }),
      options()
    )

    expect(db.rows.remoteWallets.map(r => r.id)).toEqual(['w-live'])
    expect(result.tables.remoteWallets).toMatchObject({
      skipped: 1,
      imported: 0
    })
  })

  // The id is what clashes, so a new name cannot make room for a copy.
  it('ignores "rename" on a wallet id clash: the live wallet is left untouched', async () => {
    const live = row.remoteWallet('w1', 'u1', { name: 'live' })
    const db = backupDb({ users: [row.user('u1')], remoteWallets: [live] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [row.remoteWallet('w1', 'u1', { name: 'backup' })]
      }),
      options({}, { 'remoteWallets:w1': 'rename' })
    )

    expect(db.rows.remoteWallets).toEqual([live])
    expect(result.tables.remoteWallets).toMatchObject({
      skipped: 1,
      renamed: 0
    })
  })

  it('skips a user whose pubkey belongs to another account here, and does not hand their wallet or address to that account', async () => {
    const db = backupDb({ users: [row.user('u-live', { pubkey: 'shared' })] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u-backup', { pubkey: 'shared' })],
        remoteWallets: [row.remoteWallet('w1', 'u-backup')],
        lightningAddresses: [row.lightningAddress('alice', 'u-backup')]
      }),
      options()
    )

    expect(db.rows.users.map(r => r.id)).toEqual(['u-live'])
    expect(db.rows.remoteWallets).toEqual([])
    expect(db.rows.lightningAddresses).toEqual([])
    expect(result.tables.users).toMatchObject({ skipped: 1 })
    expect(result.tables.remoteWallets).toMatchObject({
      skipped: 1,
      notes: [{ id: 'remoteWallets:w1', reason: 'fk-target-missing' }]
    })
    expect(result.tables.lightningAddresses).toMatchObject({
      skipped: 1,
      notes: [{ id: 'lightningAddresses:alice', reason: 'fk-target-missing' }]
    })
  })

  it('skips an orphaned card and, with it, its activation token, noting both', async () => {
    const db = backupDb()

    const result = await applyBackup(
      parsedBackup(['core'], {
        cards: [row.card('c1', 'design-gone')],
        cardActivationTokens: [row.activationToken('t1', 'c1')]
      }),
      options()
    )

    expect(db.rows.cards).toEqual([])
    expect(db.rows.cardActivationTokens).toEqual([])
    expect(result.tables.cards!.notes).toEqual([
      { id: 'cards:c1', reason: 'fk-target-missing' }
    ])
    expect(result.tables.cardActivationTokens!.notes).toEqual([
      { id: 'cardActivationTokens:t1', reason: 'fk-target-missing' }
    ])
  })

  it('lets a child follow a parent kept by a skipped clash (the live parent still exists)', async () => {
    const db = backupDb({
      users: [row.user('u1', { role: 'ADMIN' })]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u1')],
        lightningAddresses: [row.lightningAddress('alice', 'u1')]
      }),
      options()
    )

    expect(db.rows.users[0].role).toBe('ADMIN')
    expect(db.rows.lightningAddresses.map(r => r.username)).toEqual(['alice'])
    expect(result.tables.lightningAddresses).toMatchObject({ imported: 1 })
  })

  it('imports a row whose optional parent is gone, detached from it, instead of dropping the row', async () => {
    const db = backupDb()

    const result = await applyBackup(
      parsedBackup(['core'], {
        cardDesigns: [row.cardDesign('d1', { userId: 'ghost' })]
      }),
      options()
    )

    expect(db.rows.cardDesigns).toHaveLength(1)
    expect(db.rows.cardDesigns[0].userId).toBeNull()
    expect(result.tables.cardDesigns).toMatchObject({ imported: 1, skipped: 0 })
  })
})

describe('applyBackup merge — one primary address, one default wallet, one pending token', () => {
  it('keeps a single primary address per account when the archive itself carries two', async () => {
    const db = backupDb({ users: [row.user('u1')] })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('alice', 'u1', { isPrimary: true }),
          row.lightningAddress('bob', 'u1', { isPrimary: true })
        ]
      }),
      options()
    )

    expect(
      db.rows.lightningAddresses.filter(r => r.isPrimary).map(r => r.username)
    ).toEqual(['alice'])
    expect(db.rows.lightningAddresses).toHaveLength(2)
  })

  it('overwriting an address with the backup’s primary flag leaves the live primary in place by default', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      lightningAddresses: [
        row.lightningAddress('alice', 'u1', { isPrimary: true }),
        row.lightningAddress('bob', 'u1')
      ]
    })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('bob', 'u1', { isPrimary: true })
        ]
      }),
      options({}, { 'lightningAddresses:bob': 'overwrite' })
    )

    expect(
      db.rows.lightningAddresses.filter(r => r.isPrimary).map(r => r.username)
    ).toEqual(['alice'])
  })

  it('moves the primary flag to the backup address, demoting the live one, when preferBackupPrimary is set', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      lightningAddresses: [
        row.lightningAddress('alice', 'u1', { isPrimary: true }),
        row.lightningAddress('bob', 'u1')
      ]
    })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('bob', 'u1', { isPrimary: true })
        ]
      }),
      options(
        { preferBackupPrimary: true },
        { 'lightningAddresses:bob': 'overwrite' }
      )
    )

    expect(
      db.rows.lightningAddresses.filter(r => r.isPrimary).map(r => r.username)
    ).toEqual(['bob'])
  })

  it('imports a second default wallet as non-default rather than leaving the account with two', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w-live', 'u1', { isDefault: true })]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [row.remoteWallet('w-backup', 'u1', { isDefault: true })]
      }),
      options()
    )

    expect(byKey(db.rows.remoteWallets, 'id')).toMatchObject({
      'w-live': { isDefault: true },
      'w-backup': { isDefault: false }
    })
    expect(result.tables.remoteWallets).toMatchObject({ imported: 1 })
  })

  it('restores only one pending activation token per card and kind when the archive carries two', async () => {
    const db = backupDb({
      cardDesigns: [row.cardDesign('d1')],
      cards: [row.card('c1', 'd1')]
    })

    const result = await applyBackup(
      parsedBackup(['core'], {
        cardActivationTokens: [
          row.activationToken('t1', 'c1'),
          row.activationToken('t2', 'c1'),
          row.activationToken('t3', 'c1', { status: 'CLAIMED' })
        ]
      }),
      options()
    )

    expect(db.rows.cardActivationTokens.map(r => r.id)).toEqual(['t1', 't3'])
    expect(result.tables.cardActivationTokens).toMatchObject({
      imported: 2,
      skipped: 1
    })
  })
})

describe('applyBackup — wallet secrets', () => {
  const NWC = 'nostr+walletconnect://relay.test?secret=topsecret'

  it('stores a restored NWC connection string encrypted under this instance, never in plaintext', async () => {
    const db = backupDb({ users: [row.user('u1')] })

    await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [
          row.remoteWallet('w1', 'u1', {
            type: 'NWC',
            config: { connectionString: NWC, mode: 'SEND_RECEIVE' }
          })
        ]
      }),
      options()
    )

    const stored = db.rows.remoteWallets[0]
    expect(JSON.stringify(stored)).not.toContain('topsecret')
    expect(stored.nwcConfigEncryptedAt).toBeInstanceOf(Date)
    expect(decryptRemoteWalletConfig('w1', 'NWC', stored.config)).toEqual({
      connectionString: NWC,
      mode: 'SEND_RECEIVE'
    })
  })

  it('restores a non-NWC wallet config exactly as exported', async () => {
    const db = backupDb({ users: [row.user('u1')] })

    await applyBackup(
      parsedBackup(['core'], { remoteWallets: [row.remoteWallet('w1', 'u1')] }),
      options()
    )

    expect(db.rows.remoteWallets[0]).toMatchObject({
      config: { macaroon: 'macaroon-w1' },
      nwcConfigEncryptedAt: null
    })
  })

  it.each([{}, { connectionString: '' }, { connectionString: 7 }, null])(
    'reports an NWC wallet whose config is %j as invalid and restores the rest',
    async config => {
      const db = backupDb({ users: [row.user('u1')] })

      const result = await applyBackup(
        parsedBackup(['core'], {
          users: [row.user('u2')],
          remoteWallets: [row.remoteWallet('w1', 'u1', { type: 'NWC', config })]
        }),
        options()
      )

      expect(db.rows.users.map(r => r.id)).toEqual(['u1', 'u2'])
      expect(db.rows.remoteWallets).toEqual([])
      expect(result.tables.remoteWallets).toMatchObject({
        imported: 0,
        failed: 1,
        notes: [{ id: 'row-0', reason: 'invalid-row' }]
      })
      expect(result.hadErrors).toBe(true)
    }
  )
})

describe('applyBackup replace', () => {
  it('wipes only the tables the archive carries, children before parents, then inserts parents first', async () => {
    const db = backupDb({
      users: [row.user('old-user')],
      cardDesigns: [row.cardDesign('old-design')],
      cards: [row.card('old-card', 'old-design')],
      settings: [row.setting('domain', 'live.test')]
    })

    const result = await applyBackup(
      parsedBackup(['core', 'settings'], {
        users: [row.user('u1')],
        cardDesigns: [row.cardDesign('d1', { userId: 'u1' })],
        cards: [row.card('c1', 'd1')]
      }),
      options({ mode: 'replace' })
    )

    expect(db.rows.users.map(r => r.id)).toEqual(['u1'])
    expect(db.rows.cardDesigns.map(r => r.id)).toEqual(['d1'])
    expect(db.rows.cards.map(r => r.id)).toEqual(['c1'])
    expect(db.rows.settings).toEqual([row.setting('domain', 'live.test')])
    expect(db.writes).toEqual([
      'deleteMany:cards',
      'deleteMany:cardDesigns',
      'deleteMany:users',
      'create:users',
      'create:cardDesigns',
      'create:cards'
    ])
    expect(result.tables.users).toMatchObject({ deleted: 1, imported: 1 })
    expect(result.tables.cards).toMatchObject({ deleted: 1, imported: 1 })
    expect(result.tables.settings).toBeUndefined()
    expect(db.transactions).toBe(1)
    expect(db.writesOutsideTx()).toBe(0)
  })

  it('refuses an archive without a single record: the live rows stay', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      settings: [row.setting('domain', 'live.test')]
    })

    await expect(
      applyBackup(
        parsedBackup(['core', 'settings'], { users: [], settings: [] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow(
      'Replace refused, nothing was changed: this backup contains no records.'
    )

    expect(db.writes).toEqual([])
    expect(db.rows.users).toHaveLength(1)
    expect(db.rows.settings).toHaveLength(1)
  })

  it('refuses, before deleting anything, an archive with a row whose required parent it does not restore', async () => {
    const db = backupDb({ cardDesigns: [row.cardDesign('old-design')] })

    await expect(
      applyBackup(
        parsedBackup(['core'], {
          cardDesigns: [],
          cards: [row.card('c1', 'old-design')]
        }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('parent is neither in it nor here: cards.designId (1)')

    expect(db.rows.cardDesigns.map(r => r.id)).toEqual(['old-design'])
    expect(db.writes).toEqual([])
    expect(db.transactions).toBe(0)
  })

  it('accepts a row whose required parent lives in a table the archive leaves alone', async () => {
    const db = backupDb({ cardDesigns: [row.cardDesign('live-design')] })

    const result = await applyBackup(
      parsedBackup(['core'], { cards: [row.card('c1', 'live-design')] }),
      options({ mode: 'replace' })
    )

    expect(db.rows.cards.map(r => r.id)).toEqual(['c1'])
    expect(db.rows.cardDesigns).toHaveLength(1)
    expect(result.hadErrors).toBe(false)
  })

  it('keeps an invoice linked to a user that exists here and detaches one whose user does not', async () => {
    const db = backupDb({ users: [row.user('u1')] })

    await applyBackup(
      parsedBackup(['invoices'], {
        invoices: [
          row.invoice('i1', { userId: 'u1' }),
          row.invoice('i2', { userId: 'ghost' })
        ]
      }),
      options({ mode: 'replace' })
    )

    expect(byKey(db.rows.invoices, 'id')).toMatchObject({
      i1: { userId: 'u1' },
      i2: { userId: null }
    })
    expect(db.rows.users).toHaveLength(1)
  })

  it('refuses to replace when an archive row is invalid: the live rows stay', async () => {
    const live = [
      row.setting('domain', 'live.test'),
      row.setting('title', 'Live')
    ]
    const db = backupDb({ settings: live })

    await expect(
      applyBackup(
        parsedBackup(['settings'], {
          settings: [
            row.setting('domain', 'backup.test'),
            { ...row.setting('title', 'Backup'), value: null }
          ]
        }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('rows that are not valid: settings (1)')

    expect(db.rows.settings).toEqual(live)
    expect(db.writes).toEqual([])
  })
})

describe('applyBackup — the primary Nostr identity of a restored user', () => {
  it('is written with the user on a replace, with the label it had here', async () => {
    const db = backupDb({ users: [row.user('live', { pubkey: 'admin' })] })
    db.identities.push(
      { pubkey: 'admin', userId: 'live', isPrimary: true, label: 'Laptop' },
      { pubkey: 'gone', userId: 'live', isPrimary: true, label: 'Old' }
    )

    await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u1', { pubkey: 'admin' }), row.user('u2')]
      }),
      options({ mode: 'replace' })
    )

    expect(db.identities).toMatchObject([
      { pubkey: 'admin', userId: 'u1', isPrimary: true, label: 'Laptop' },
      { pubkey: 'pubkey-u2', userId: 'u2', isPrimary: true, label: null }
    ])
  })

  it('is written with the user on a merge, only for the users it inserted', async () => {
    const db = backupDb({ users: [row.user('live')] })

    await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('live', { role: 'ADMIN' }), row.user('u1')]
      }),
      options({ defaultStrategy: 'overwrite' })
    )

    expect(db.identities.map(i => i.userId)).toEqual(['u1'])
  })

  it('is not written for users whose table rolled back', async () => {
    const db = backupDb()
    db.tx.user.create
      .mockImplementationOnce(db.tx.user.create.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('unique constraint violated'))

    await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u1'), row.user('u2')],
        cardDesigns: [row.cardDesign('d1')]
      }),
      options({ atomic: false })
    )

    expect(db.rows.cardDesigns).toHaveLength(1)
    expect(db.identities).toEqual([])
  })
})

describe('applyBackup merge — says what it left out', () => {
  it('notes the account it skipped because its key already has one here', async () => {
    backupDb({ users: [row.user('u-live', { pubkey: 'shared' })] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u-backup', { pubkey: 'shared' })]
      }),
      options()
    )

    expect(result.tables.users!.notes).toEqual([
      { id: 'users:u-backup', reason: 'account-already-here' }
    ])
  })

  it('notes the proxy configuration it kept', async () => {
    backupDb({ proxyServiceConfig: [row.proxyConfig()] })

    const result = await applyBackup(
      parsedBackup(['settings'], {
        proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })]
      }),
      options()
    )

    expect(result.tables.proxyServiceConfig!.notes).toEqual([
      { id: 'proxyServiceConfig:default', reason: 'proxy-config-kept' }
    ])
  })
})

describe('applyBackup — a proxy configuration the settings route would refuse', () => {
  it.each([
    ['a fee above the maximum', { feeBps: 1001 }],
    ['a negative fee', { feeBps: -1 }],
    ['a connection string without a wallet', { nwcCiphertext: 'nostr+x://' }],
    ['a signing key that is not one', { receiptNsecCiphertext: 'nsec1nope' }],
    [
      'a signing key that is not the one of the published pubkey',
      {
        receiptNsecCiphertext: 'a'.repeat(64),
        receiptPubkey: 'e'.repeat(64)
      }
    ]
  ])('is an invalid row: %s', async (_label, over) => {
    const db = backupDb()

    const result = await applyBackup(
      parsedBackup(['settings'], {
        proxyServiceConfig: [row.proxyConfig(over)]
      }),
      options()
    )

    expect(db.rows.proxyServiceConfig).toEqual([])
    expect(result.tables.proxyServiceConfig).toMatchObject({ failed: 1 })
  })

  it('stores a signing key given as nsec in the form the proxy reads', async () => {
    const db = backupDb()
    const key = 'a'.repeat(64)

    await applyBackup(
      parsedBackup(['settings'], {
        proxyServiceConfig: [
          row.proxyConfig({
            receiptNsecCiphertext: nip19.nsecEncode(Buffer.from(key, 'hex'))
          })
        ]
      }),
      options()
    )

    expect(
      decryptProxySecret(
        db.rows.proxyServiceConfig[0].receiptNsecCiphertext as Uint8Array,
        'default',
        'receipt-nsec'
      )
    ).toBe(key)
  })
})

describe('applyBackup replace — what it refuses to destroy', () => {
  it('counts extra keys, not the primary one every account has, and says how to go on', async () => {
    const db = backupDb({ users: [row.user('live')] })
    const identities = { primary: 1, extra: 0 }
    vi.mocked(prismaMock.nostrIdentity.count).mockImplementation(((args?: {
      where?: { isPrimary?: boolean }
    }) =>
      Promise.resolve(
        args?.where?.isPrimary === false
          ? identities.extra
          : identities.primary + identities.extra
      )) as never)
    const replace = () =>
      applyBackup(
        parsedBackup(['core'], { users: [row.user('u1')] }),
        options({ mode: 'replace' })
      )

    identities.extra = 1
    await expect(replace()).rejects.toThrow(
      'nostrIdentity (1). On a new instance, delete those passkeys and unlink those extra keys on the Account page, then replace again.'
    )
    expect(db.rows.users.map(r => r.id)).toEqual(['live'])

    identities.extra = 0
    await replace()
    expect(db.rows.users.map(r => r.id)).toEqual(['u1'])
  })

  it('refuses to replace accounts while invoices it leaves alone belong to one, unless the archive carries invoices', async () => {
    const db = backupDb({
      users: [row.user('live')],
      invoices: [row.invoice('i-live', { userId: 'live' })]
    })
    vi.mocked(prismaMock.invoice.count).mockResolvedValue(1)

    await expect(
      applyBackup(
        parsedBackup(['core'], { users: [row.user('live')] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('1 invoice(s) here would lose their account and wallet')
    expect(db.writes).toEqual([])

    await applyBackup(
      parsedBackup(['core', 'invoices'], {
        users: [row.user('live')],
        invoices: [row.invoice('i1', { userId: 'live' })]
      }),
      options({ mode: 'replace' })
    )
    expect(db.rows.invoices).toMatchObject([{ id: 'i1', userId: 'live' }])
  })

  const count = (model: 'proxyPayment' | 'passkeyCredential' | 'voucher') =>
    vi.mocked(prismaMock[model].count) as unknown as ReturnType<typeof vi.fn>
  /** `unsettled` answers the status-filtered count, `all` the plain one. */
  const proxyPayments = (unsettled: number, all: number) =>
    count('proxyPayment').mockImplementation(
      async (args?: { where?: unknown }) => (args?.where ? unsettled : all)
    )

  it('refuses to replace invoices while proxy payments are unsettled, and says how many', async () => {
    const db = backupDb({ invoices: [row.invoice('live')] })
    proxyPayments(3, 5)

    await expect(
      applyBackup(
        parsedBackup(['invoices'], { invoices: [row.invoice('i1')] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('3 LUD-16 proxy payment(s) are not settled yet')

    expect(count('proxyPayment')).toHaveBeenCalledWith({
      where: { status: { notIn: ['COMPLETED', 'EXPIRED'] } }
    })
    expect(db.rows.invoices.map(r => r.id)).toEqual(['live'])
    expect(db.writes).toEqual([])
  })

  it('refuses to replace the proxy configuration while a proxy invoice is being issued', async () => {
    const db = backupDb({ proxyServiceConfig: [row.proxyConfig()] })
    vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(0)
    liveIntents(1)

    await expect(
      applyBackup(
        parsedBackup(['settings'], {
          proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })]
        }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('1 LUD-16 proxy payment(s) are not settled yet')

    expect(db.writes).toEqual([])
  })

  it('refuses to replace the proxy configuration while proxy payments are unsettled', async () => {
    const db = backupDb({ proxyServiceConfig: [row.proxyConfig()] })
    proxyPayments(1, 1)

    await expect(
      applyBackup(
        parsedBackup(['settings'], {
          settings: [row.setting('domain', 'example.com')],
          proxyServiceConfig: []
        }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('1 LUD-16 proxy payment(s) are not settled yet')

    expect(db.rows.proxyServiceConfig).toHaveLength(1)
  })

  it('refuses to replace invoices when settled proxy payments would be deleted with them', async () => {
    const db = backupDb({ invoices: [row.invoice('live')] })
    proxyPayments(0, 4)

    await expect(
      applyBackup(
        parsedBackup(['invoices'], { invoices: [row.invoice('i1')] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('data this backup does not carry: proxyPayment (4)')

    expect(db.rows.invoices.map(r => r.id)).toEqual(['live'])
  })

  it('refuses to replace users while their passkeys or vouchers would be deleted with them, naming each table', async () => {
    const db = backupDb({ users: [row.user('live')] })
    count('passkeyCredential').mockResolvedValue(2)
    count('voucher').mockResolvedValue(1)

    await expect(
      applyBackup(
        parsedBackup(['core'], { users: [row.user('u1')] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow(
      'data this backup does not carry: passkeyCredential (2), voucher (1). Restore in merge mode instead.'
    )

    expect(db.rows.users.map(r => r.id)).toEqual(['live'])
    expect(db.writes).toEqual([])
    expect(db.transactions).toBe(0)
  })

  it('refuses a partial archive that would empty, by cascade, a backup table it does not carry', async () => {
    backupDb({ users: [row.user('live')] })
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(7)

    await expect(
      applyBackup(
        parsedBackup(['core'], { users: [row.user('u1')] }),
        options({ mode: 'replace' })
      )
    ).rejects.toThrow('lightningAddress (7)')
  })

  it('lets a cascade through when the archive restores that table itself', async () => {
    const db = backupDb({ users: [row.user('live')] })
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(7)

    await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u1')],
        remoteWallets: [],
        lightningAddresses: [row.lightningAddress('alice', 'u1')]
      }),
      options({ mode: 'replace' })
    )

    expect(db.rows.users.map(r => r.id)).toEqual(['u1'])
    expect(db.rows.lightningAddresses.map(r => r.username)).toEqual(['alice'])
  })
})

/** Invoices being issued now; an expired intent is left out of the count. */
function liveIntents(count: number) {
  vi.mocked(prismaMock.proxyInvoiceIntent.count).mockImplementation(
    (async (args?: { where?: { expiresAt?: { gt?: Date } } }) =>
      args?.where?.expiresAt?.gt ? count : count + 5) as never
  )
}

describe('applyBackup — a payer pays while the restore waits for the proxy lock', () => {
  /** Nothing is in flight until the lock is granted: another session had it. */
  function payWhileWaiting(db: ReturnType<typeof backupDb>) {
    const lock = db.tx.$executeRaw as unknown as ReturnType<typeof vi.fn>
    lock.mockImplementationOnce(async () => {
      // Taken after another statement, it can deadlock with who has it.
      const earlier = Object.values(db.tx)
        .flatMap(model => Object.values(model))
        .filter(fn => vi.isMockFunction(fn) && fn.mock.calls.length > 0)
      expect(earlier).toEqual([])
      vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(1)
      return 0
    })
  }

  it.each([
    ['invoices', true],
    ['invoices', false],
    ['settings', true],
    ['settings', false]
  ] as const)(
    'refuses to replace %s and changes nothing (atomic: %s)',
    async (category, atomic) => {
      const live = {
        invoices: [row.invoice('live')],
        proxyServiceConfig: [row.proxyConfig({ feeBps: 50 })]
      }
      const db = backupDb(live)
      // The checks before the transaction count too, and see nothing.
      vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(0)
      payWhileWaiting(db)

      await expect(
        applyBackup(
          parsedBackup(
            [category],
            category === 'invoices'
              ? { invoices: [row.invoice('i1')] }
              : { proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })] }
          ),
          options({ mode: 'replace', atomic })
        )
      ).rejects.toThrow(
        'Replace refused, nothing was changed: 1 LUD-16 proxy payment(s) are not settled yet'
      )

      expect(db.writes).toEqual([])
      expect(db.rows).toMatchObject(live)
    }
  )

  it.each([true, false])(
    'keeps the live configuration in a merge, and says why (atomic: %s)',
    async atomic => {
      const db = backupDb({
        proxyServiceConfig: [row.proxyConfig({ feeBps: 50 })]
      })
      payWhileWaiting(db)

      const result = await applyBackup(
        parsedBackup(['settings'], {
          proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })]
        }),
        options({ atomic }, { 'proxyServiceConfig:default': 'overwrite' })
      )

      expect(db.rows.proxyServiceConfig[0].feeBps).toBe(50)
      expect(result.tables.proxyServiceConfig).toMatchObject({
        overwritten: 0,
        skipped: 1,
        notes: [{ reason: 'proxy-payments-unsettled' }]
      })
    }
  )

  it('leaves the proxy alone when the backup touches neither invoices nor its configuration', async () => {
    const db = backupDb({ users: [row.user('live')] })

    await applyBackup(
      parsedBackup(['core'], { users: [row.user('u1')] }),
      options({ mode: 'merge' })
    )

    expect(db.tx.$executeRaw).not.toHaveBeenCalled()
  })
})

describe('applyBackup merge — the proxy configuration', () => {
  it.each([
    ['proxy payments are unsettled', 2, 0],
    ['a proxy invoice is being issued', 0, 1]
  ])(
    'keeps the live configuration while %s, and says why',
    async (_label, unsettled, issuing) => {
      const db = backupDb({
        proxyServiceConfig: [row.proxyConfig({ feeBps: 50 })]
      })
      vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(unsettled)
      liveIntents(issuing)

      const result = await applyBackup(
        parsedBackup(['settings'], {
          proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })]
        }),
        options({}, { 'proxyServiceConfig:default': 'overwrite' })
      )

      expect(db.rows.proxyServiceConfig[0].feeBps).toBe(50)
      expect(db.writes).toEqual([])
      expect(result.tables.proxyServiceConfig).toMatchObject({
        overwritten: 0,
        skipped: 1,
        notes: [
          {
            id: 'proxyServiceConfig:default',
            reason: 'proxy-payments-unsettled'
          }
        ]
      })
    }
  )

  it('sees an invoice that stops being issued and becomes a payment between the two reads', async () => {
    const db = backupDb({
      proxyServiceConfig: [row.proxyConfig({ feeBps: 50 })]
    })
    // One transaction deletes the intent and creates its payment.
    let issued = false
    const readThenIssue = (count: () => number) => async () => {
      const seen = count()
      issued = true
      return seen
    }
    vi.mocked(prismaMock.proxyPayment.count).mockImplementation(
      readThenIssue(() => (issued ? 1 : 0)) as never
    )
    vi.mocked(prismaMock.proxyInvoiceIntent.count).mockImplementation(
      readThenIssue(() => (issued ? 0 : 1)) as never
    )

    await applyBackup(
      parsedBackup(['settings'], {
        proxyServiceConfig: [row.proxyConfig({ feeBps: 900 })]
      }),
      options({}, { 'proxyServiceConfig:default': 'overwrite' })
    )

    expect(db.rows.proxyServiceConfig[0].feeBps).toBe(50)
  })

  it('overwrites it when asked and nothing is in flight, sealing the secrets under this vault key', async () => {
    const db = backupDb({
      proxyServiceConfig: [row.proxyConfig({ feeBps: 50 })]
    })
    vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(0)

    await applyBackup(
      parsedBackup(['settings'], {
        proxyServiceConfig: [
          row.proxyConfig({
            feeBps: 900,
            nwcCiphertext: PROXY_NWC,
            receiptNsecCiphertext: 'a'.repeat(64)
          })
        ]
      }),
      options({}, { 'proxyServiceConfig:default': 'overwrite' })
    )

    const stored = db.rows.proxyServiceConfig[0]
    expect(stored.feeBps).toBe(900)
    expect(
      Buffer.from(stored.nwcCiphertext as Uint8Array).toString()
    ).not.toContain('d'.repeat(64))
    expect(
      decryptProxySecret(stored.nwcCiphertext as Uint8Array, 'default', 'nwc')
    ).toBe(PROXY_NWC)
    expect(
      decryptProxySecret(
        stored.receiptNsecCiphertext as Uint8Array,
        'default',
        'receipt-nsec'
      )
    ).toBe('a'.repeat(64))
  })
})

describe('applyBackup — a write fails in the middle', () => {
  const twoTables = () =>
    parsedBackup(['settings', 'plugins'], {
      settings: [row.setting('a', '1'), row.setting('b', '2')],
      pluginRecords: [row.pluginRecord('p1'), row.pluginRecord('p2')]
    })
  const live = () => ({ settings: [row.setting('live', 'kept')] })

  it('atomic merge: nothing is committed and the error reaches the caller', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create
      .mockImplementationOnce(
        db.tx.pluginRecord.create.getMockImplementation()!
      )
      .mockRejectedValueOnce(new Error('unique constraint violated'))

    await expect(applyBackup(twoTables(), options())).rejects.toThrow(
      'unique constraint violated'
    )

    expect(db.transactions).toBe(1)
    expect(db.rows.settings).toEqual(live().settings)
    expect(db.rows.pluginRecords).toEqual([])
    expect(db.writesOutsideTx()).toBe(0)
  })

  it('atomic replace: the wiped rows are still there and the error reaches the caller', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create.mockRejectedValueOnce(new Error('disk full'))

    await expect(
      applyBackup(twoTables(), options({ mode: 'replace' }))
    ).rejects.toThrow('disk full')

    expect(db.rows.settings).toEqual(live().settings)
    expect(db.rows.pluginRecords).toEqual([])
  })

  it('drops the cached settings snapshot even when the restore throws', async () => {
    const db = backupDb(live())
    db.tx.settings.create.mockRejectedValueOnce(new Error('boom'))

    await expect(applyBackup(twoTables(), options())).rejects.toThrow('boom')

    expect(invalidateHotSettingsCache).toHaveBeenCalledTimes(1)
  })

  it('non-atomic merge: only the failing table is rolled back, and the error names it', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create
      .mockImplementationOnce(
        db.tx.pluginRecord.create.getMockImplementation()!
      )
      .mockRejectedValueOnce(new Error('unique constraint violated'))

    const result = await applyBackup(twoTables(), options({ atomic: false }))

    expect(db.transactions).toBe(2)
    expect(db.rows.settings.map(r => r.name)).toEqual(['live', 'a', 'b'])
    expect(db.rows.pluginRecords).toEqual([])
    expect(result.tables.settings).toMatchObject({ imported: 2, failed: 0 })
    expect(result.tables.pluginRecords).toMatchObject({ failed: 1 })
    expect(result.errors).toEqual([
      { table: 'pluginRecords', message: 'unique constraint violated' }
    ])
    expect(result.hadErrors).toBe(true)
  })

  it('non-atomic merge: reports no imported rows for the table that was rolled back', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create
      .mockImplementationOnce(
        db.tx.pluginRecord.create.getMockImplementation()!
      )
      .mockRejectedValueOnce(new Error('unique constraint violated'))

    const result = await applyBackup(twoTables(), options({ atomic: false }))

    expect(db.rows.pluginRecords).toEqual([])
    expect(result.tables.pluginRecords!.imported).toBe(0)
  })

  it('non-atomic merge: a row whose parent was in the table that rolled back is skipped, not inserted', async () => {
    const db = backupDb()
    db.tx.user.create
      .mockImplementationOnce(db.tx.user.create.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('unique constraint violated'))

    const result = await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u1'), row.user('u2')],
        lightningAddresses: [row.lightningAddress('alice', 'u1')]
      }),
      options({ atomic: false })
    )

    expect(db.rows.users).toEqual([])
    expect(db.rows.lightningAddresses).toEqual([])
    expect(result.tables.lightningAddresses).toMatchObject({
      imported: 0,
      skipped: 1,
      notes: [{ id: 'lightningAddresses:alice', reason: 'fk-target-missing' }]
    })
  })

  it('non-atomic replace still runs in one transaction: a failure leaves every live row in place', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create.mockRejectedValueOnce(new Error('disk full'))

    const result = await applyBackup(
      twoTables(),
      options({ mode: 'replace', atomic: false })
    )

    expect(db.transactions).toBe(1)
    expect(db.rows.settings).toEqual(live().settings)
    expect(db.rows.pluginRecords).toEqual([])
    expect(result.errors).toEqual([{ message: 'disk full' }])
    expect(result.hadErrors).toBe(true)
  })

  it('non-atomic replace: reports nothing deleted or imported after its transaction rolled back', async () => {
    const db = backupDb(live())
    db.tx.pluginRecord.create.mockRejectedValueOnce(new Error('disk full'))

    const result = await applyBackup(
      twoTables(),
      options({ mode: 'replace', atomic: false })
    )

    expect(db.rows.settings).toEqual(live().settings)
    expect(result.tables.settings).toMatchObject({ deleted: 0, imported: 0 })
  })

  it('overwrite does not write a link to a wallet that is neither in the archive nor here', async () => {
    const db = backupDb({
      users: [row.user('u1')],
      lightningAddresses: [row.lightningAddress('bob', 'u1')]
    })

    await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('bob', 'u1', { remoteWalletId: 'wallet-gone' })
        ]
      }),
      options({}, { 'lightningAddresses:bob': 'overwrite' })
    )

    expect(db.rows.lightningAddresses[0].remoteWalletId).not.toBe('wallet-gone')
  })

  it('overwrite keeps the live address, and says why, when the owner in the backup exists nowhere', async () => {
    const live = row.lightningAddress('bob', 'u1')
    const db = backupDb({ users: [row.user('u1')], lightningAddresses: [live] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [row.lightningAddress('bob', 'ghost')]
      }),
      options({}, { 'lightningAddresses:bob': 'overwrite' })
    )

    expect(db.rows.lightningAddresses).toEqual([live])
    expect(result.tables.lightningAddresses).toMatchObject({
      skipped: 1,
      overwritten: 0,
      notes: [{ id: 'lightningAddresses:bob', reason: 'fk-target-missing' }]
    })
  })
})

describe('applyBackup merge — strategies that must not reach further than they say', () => {
  it('defaultStrategy=overwrite still skips a user whose pubkey belongs to another account here', async () => {
    const live = row.user('u-live', { pubkey: 'shared', role: 'ADMIN' })
    const db = backupDb({ users: [live] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        users: [row.user('u-backup', { pubkey: 'shared' })]
      }),
      options({ defaultStrategy: 'overwrite' })
    )

    expect(db.rows.users).toEqual([live])
    expect(result.tables.users).toMatchObject({ skipped: 1, overwritten: 0 })
  })

  it('defaultStrategy=overwrite imports a wallet with a taken name under a new name, leaving the live wallet as it was', async () => {
    const live = row.remoteWallet('w-live', 'u1', { name: 'main' })
    const db = backupDb({ users: [row.user('u1')], remoteWallets: [live] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        remoteWallets: [row.remoteWallet('w-backup', 'u1', { name: 'main' })]
      }),
      options({ defaultStrategy: 'overwrite' })
    )

    expect(db.rows.remoteWallets[0]).toEqual(live)
    expect(db.rows.remoteWallets[1]).toMatchObject({
      id: 'w-backup',
      name: 'main-1'
    })
    expect(result.tables.remoteWallets).toMatchObject({
      renamed: 1,
      overwritten: 0
    })
  })

  it('overwrites a cached profile image matched on npub + kind and leaves the other kind alone', async () => {
    const cover = row.profileImage('npub1', 'COVER', {
      remoteUrl: 'https://live/cover'
    })
    const db = backupDb({
      nostrProfileCache: [row.profile('npub1')],
      nostrProfileImageCache: [
        row.profileImage('npub1', 'AVATAR', {
          remoteUrl: 'https://live/avatar'
        }),
        cover
      ]
    })

    const result = await applyBackup(
      parsedBackup(['nostrCache'], {
        nostrProfileImageCache: [
          row.profileImage('npub1', 'AVATAR', {
            remoteUrl: 'https://backup/avatar'
          })
        ]
      }),
      options({ defaultStrategy: 'overwrite' })
    )

    expect(db.rows.nostrProfileImageCache).toHaveLength(2)
    expect(db.rows.nostrProfileImageCache[0]).toMatchObject({
      kind: 'AVATAR',
      remoteUrl: 'https://backup/avatar'
    })
    expect(db.rows.nostrProfileImageCache[1]).toEqual(cover)
    expect(result.tables.nostrProfileImageCache).toMatchObject({
      overwritten: 1
    })
  })

  it('does not create a renamed address for an owner that exists neither in the archive nor here', async () => {
    const live = row.lightningAddress('bob', 'u2')
    const db = backupDb({ users: [row.user('u2')], lightningAddresses: [live] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        lightningAddresses: [row.lightningAddress('bob', 'ghost')]
      }),
      options({}, { 'lightningAddresses:bob': 'rename' })
    )

    expect(db.rows.lightningAddresses).toEqual([live])
    expect(result.tables.lightningAddresses).toMatchObject({
      skipped: 1,
      renamed: 0
    })
  })
})
