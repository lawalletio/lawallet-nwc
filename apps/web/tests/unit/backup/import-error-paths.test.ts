import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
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

  // Suspicious, see the report: these rows vanish from the restore unannounced.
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

  // Suspicious, see the report: analyze offers "rename" for this clash.
  it('treats "rename" on a wallet id clash as a skip: the live wallet is left untouched', async () => {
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

  // Suspicious, see the report: analyze accepts this archive, import answers 500.
  it('refuses the whole restore, before opening a transaction, when an NWC wallet has no connection string', async () => {
    const db = backupDb({ users: [row.user('u1')] })

    await expect(
      applyBackup(
        parsedBackup(['core'], {
          users: [row.user('u2')],
          remoteWallets: [
            row.remoteWallet('w1', 'u1', { type: 'NWC', config: {} })
          ]
        }),
        options()
      )
    ).rejects.toThrow('NWC remote wallet config has no connectionString')

    expect(db.transactions).toBe(0)
    expect(db.rows.users.map(r => r.id)).toEqual(['u1'])
  })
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

  it('does not insert a row whose required parent the archive does not restore', async () => {
    const db = backupDb({ cardDesigns: [row.cardDesign('old-design')] })

    const result = await applyBackup(
      parsedBackup(['core'], {
        cardDesigns: [],
        cards: [row.card('c1', 'old-design')]
      }),
      options({ mode: 'replace' })
    )

    expect(db.rows.cards).toEqual([])
    expect(result.tables.cards).toMatchObject({ imported: 0, skipped: 1 })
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

  // Suspicious, see the report: the live rows are gone although part of the
  // archive could not be read.
  it('replaces the table even when some archive rows are invalid: those rows are lost and reported as failed', async () => {
    const db = backupDb({
      settings: [
        row.setting('domain', 'live.test'),
        row.setting('title', 'Live')
      ]
    })

    const result = await applyBackup(
      parsedBackup(['settings'], {
        settings: [
          row.setting('domain', 'backup.test'),
          { ...row.setting('title', 'Backup'), value: null }
        ]
      }),
      options({ mode: 'replace' })
    )

    expect(db.rows.settings.map(r => [r.name, r.value])).toEqual([
      ['domain', 'backup.test']
    ])
    expect(result.tables.settings).toMatchObject({
      deleted: 2,
      imported: 1,
      failed: 1,
      notes: [{ id: 'row-1', reason: 'invalid-row' }]
    })
    expect(result.hadErrors).toBe(true)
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

  // BUG: the table's transaction rolled back, so none of its rows were
  // imported; the report should say imported 0 (as the atomic path does).
  it.fails(
    'non-atomic merge: reports no imported rows for the table that was rolled back',
    async () => {
      const db = backupDb(live())
      db.tx.pluginRecord.create
        .mockImplementationOnce(
          db.tx.pluginRecord.create.getMockImplementation()!
        )
        .mockRejectedValueOnce(new Error('unique constraint violated'))

      const result = await applyBackup(twoTables(), options({ atomic: false }))

      expect(db.rows.pluginRecords).toEqual([])
      expect(result.tables.pluginRecords!.imported).toBe(0)
    }
  )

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

  // BUG: everything rolled back, yet the report keeps the counts staged inside
  // the transaction; it should say deleted 0 / imported 0 for every table.
  it.fails(
    'non-atomic replace: reports nothing deleted or imported after its transaction rolled back',
    async () => {
      const db = backupDb(live())
      db.tx.pluginRecord.create.mockRejectedValueOnce(new Error('disk full'))

      const result = await applyBackup(
        twoTables(),
        options({ mode: 'replace', atomic: false })
      )

      expect(db.rows.settings).toEqual(live().settings)
      expect(result.tables.settings).toMatchObject({ deleted: 0, imported: 0 })
    }
  )

  // BUG: a fresh insert nulls an optional link whose target is gone; an
  // overwrite writes it as is, which Postgres rejects (FK), failing the restore.
  it.fails(
    'overwrite does not write a link to a wallet that is neither in the archive nor here',
    async () => {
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

      expect(db.rows.lightningAddresses[0].remoteWalletId).not.toBe(
        'wallet-gone'
      )
    }
  )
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
