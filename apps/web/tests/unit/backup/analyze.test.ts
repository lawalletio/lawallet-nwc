import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, parsedBackup, row } from '@/tests/helpers/backup-db'
import packageJson from '../../../package.json'

// What these tests protect: the analysis is the plan the admin approves before
// a restore. It must read only, account for every row of the archive, and
// never call a restorable row an orphan or an orphan restorable.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { analyzeBackup } from '@/lib/backup/analyze'

const queryRaw = prismaMock.$queryRaw as unknown as ReturnType<typeof vi.fn>

beforeEach(() => {
  resetPrismaMock()
})

describe('analyzeBackup — classifying the archive against the live database', () => {
  it('accounts for every row as new, identical, conflicting or invalid', async () => {
    backupDb({
      settings: [
        row.setting('domain', 'example.com'),
        row.setting('title', 'Old')
      ]
    })

    const plan = await analyzeBackup(
      parsedBackup(['settings'], {
        settings: [
          row.setting('domain', 'example.com'),
          row.setting('title', 'New'),
          row.setting('fresh', 'value'),
          { ...row.setting('broken', 'x'), value: 42 }
        ]
      })
    )

    expect(plan.tables.settings!.counts).toEqual({
      total: 4,
      new: 1,
      identical: 1,
      conflicting: 1,
      invalid: 1
    })
    expect(plan.tables.settings!.conflicts.map(c => [c.id, c.kind])).toEqual([
      ['settings:broken', 'invalid-row'],
      ['settings:title', 'pk']
    ])
  })

  it('writes nothing: no transaction is opened and the live rows stay as they were', async () => {
    const db = backupDb({
      settings: [row.setting('title', 'Old')],
      users: [row.user('u1')]
    })
    const before = structuredClone(db.rows)

    await analyzeBackup(
      parsedBackup(['settings', 'core'], {
        users: [row.user('u1', { role: 'ADMIN' }), row.user('u2')],
        settings: [row.setting('title', 'New'), row.setting('fresh', 'v')]
      })
    )

    expect(db.transactions).toBe(0)
    expect(db.writes).toEqual([])
    expect(db.writesOutsideTx()).toBe(0)
    expect(db.rows).toEqual(before)
  })

  it('offers only "skip" for a row that fails its schema', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['core'], { users: [row.user('u1', { role: 'SUPERUSER' })] })
    )

    expect(plan.tables.users!.conflicts).toEqual([
      expect.objectContaining({
        id: 'users:u1',
        kind: 'invalid-row',
        allowedStrategies: ['skip'],
        suggestedStrategy: 'skip'
      })
    ])
  })

  it('identifies an unreadable row by its position when it carries no primary key', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['settings'], { settings: [42, null, { value: 'x' }] })
    )

    expect(plan.tables.settings!.counts).toMatchObject({ total: 3, invalid: 3 })
    expect(plan.tables.settings!.conflicts.map(c => c.id)).toEqual([
      'settings:row-0',
      'settings:row-1',
      'settings:row-2'
    ])
  })

  it('only reports tables the archive actually carries', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['core', 'settings'], { users: [row.user('u1')] })
    )

    expect(Object.keys(plan.tables)).toEqual(['users'])
  })

  // Suspicious, see the report: nothing tells the admin these rows are dropped.
  it('leaves out a table whose category the manifest does not declare', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(
        ['settings'],
        {
          settings: [row.setting('domain', 'example.com')],
          users: [row.user('u1')]
        },
        { appVersion: packageJson.version }
      )
    )

    expect(Object.keys(plan.tables)).toEqual(['settings'])
    expect(plan.warnings).toEqual([])
  })
})

describe('analyzeBackup — parents and orphans', () => {
  it('does not call a wallet an orphan when its owner already exists here but is not in the archive', async () => {
    backupDb({ users: [row.user('u1')] })

    const plan = await analyzeBackup(
      parsedBackup(['core'], { remoteWallets: [row.remoteWallet('w1', 'u1')] })
    )

    expect(plan.tables.remoteWallets!.counts).toMatchObject({
      new: 1,
      conflicting: 0
    })
  })

  it('accepts a child whose parent travels in the same archive', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        users: [row.user('u1')],
        remoteWallets: [row.remoteWallet('w1', 'u1')]
      })
    )

    expect(plan.tables.remoteWallets!.counts).toMatchObject({
      new: 1,
      conflicting: 0
    })
  })

  it('flags a wallet whose owner is neither in the archive nor here as unrestorable', async () => {
    backupDb({ users: [row.user('someone-else')] })

    const plan = await analyzeBackup(
      parsedBackup(['core'], { remoteWallets: [row.remoteWallet('w1', 'u1')] })
    )

    expect(plan.tables.remoteWallets!.counts).toMatchObject({
      new: 0,
      conflicting: 1
    })
    expect(plan.tables.remoteWallets!.conflicts).toEqual([
      expect.objectContaining({
        id: 'remoteWallets:w1',
        kind: 'fk-target-missing',
        field: 'userId',
        allowedStrategies: ['skip']
      })
    ])
  })

  it('treats an address as orphaned when its owner row in the archive is invalid', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        users: [row.user('u1', { pubkey: '' })],
        lightningAddresses: [row.lightningAddress('alice', 'u1')]
      })
    )

    expect(plan.tables.users!.counts).toMatchObject({ invalid: 1, new: 0 })
    expect(plan.tables.lightningAddresses!.conflicts[0]).toMatchObject({
      kind: 'fk-target-missing',
      field: 'userId'
    })
  })

  it('does not require an optional parent: a design whose owner is gone is still new', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        cardDesigns: [row.cardDesign('d1', { userId: 'ghost' })]
      })
    )

    expect(plan.tables.cardDesigns!.counts).toMatchObject({
      new: 1,
      conflicting: 0
    })
  })
})

describe('analyzeBackup — uniqueness clashes with live rows', () => {
  it('offers a rename for a wallet whose name the same account already uses under another id', async () => {
    backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w-live', 'u1', { name: 'main' })]
    })

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        remoteWallets: [
          row.remoteWallet('w-backup', 'u1', { name: 'main' }),
          row.remoteWallet('w-other', 'u1', { name: 'savings' })
        ]
      })
    )

    expect(plan.tables.remoteWallets!.counts).toMatchObject({
      new: 1,
      conflicting: 1
    })
    expect(plan.tables.remoteWallets!.conflicts).toEqual([
      expect.objectContaining({
        id: 'remoteWallets:w-backup',
        kind: 'secondary-unique',
        existingId: 'w-live',
        existingOwnerId: 'u1',
        allowedStrategies: ['skip', 'rename'],
        suggestedStrategy: 'rename'
      })
    ])
  })

  it('does not report two chipless cards as clashing on their (absent) chip or write token', async () => {
    backupDb({
      cardDesigns: [row.cardDesign('d1')],
      cards: [row.card('c-live', 'd1')]
    })

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        cards: [row.card('c1', 'd1'), row.card('c2', 'd1')]
      })
    )

    expect(plan.tables.cards!.counts).toMatchObject({ new: 2, conflicting: 0 })
  })

  it('reports a card whose chip is already paired with another card here', async () => {
    backupDb({
      cardDesigns: [row.cardDesign('d1')],
      ntag424s: [row.ntag424('chip-1')],
      cards: [row.card('c-live', 'd1', { ntag424Cid: 'chip-1' })]
    })

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        cards: [row.card('c1', 'd1', { ntag424Cid: 'chip-1' })]
      })
    )

    expect(plan.tables.cards!.conflicts).toEqual([
      expect.objectContaining({
        kind: 'secondary-unique',
        field: 'ntag424Cid',
        existingId: 'c-live',
        allowedStrategies: ['skip']
      })
    ])
  })

  it('matches cached profile images on the full composite key (npub + kind)', async () => {
    backupDb({
      nostrProfileCache: [row.profile('npub1')],
      nostrProfileImageCache: [
        row.profileImage('npub1', 'AVATAR'),
        row.profileImage('npub1', 'COVER', { remoteUrl: 'https://old/cover' })
      ]
    })

    const plan = await analyzeBackup(
      parsedBackup(['nostrCache'], {
        nostrProfileCache: [row.profile('npub1'), row.profile('npub2')],
        nostrProfileImageCache: [
          row.profileImage('npub1', 'AVATAR'),
          row.profileImage('npub1', 'COVER'),
          row.profileImage('npub2', 'AVATAR')
        ]
      })
    )

    expect(plan.tables.nostrProfileImageCache!.counts).toEqual({
      total: 3,
      new: 1,
      identical: 1,
      conflicting: 1,
      invalid: 0
    })
  })

  it('flags a pending activation token only against a live pending token of the same card and kind', async () => {
    backupDb({
      cardDesigns: [row.cardDesign('d1')],
      cards: [row.card('c1', 'd1')],
      cardActivationTokens: [row.activationToken('t-live', 'c1')]
    })

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        cardActivationTokens: [
          row.activationToken('t-pending', 'c1'),
          row.activationToken('t-claimed', 'c1', { status: 'CLAIMED' }),
          row.activationToken('t-forever', 'c1', { qrKind: 'FOREVER' })
        ]
      })
    )

    expect(plan.tables.cardActivationTokens!.counts).toMatchObject({
      new: 2,
      conflicting: 1
    })
    expect(plan.tables.cardActivationTokens!.conflicts).toEqual([
      expect.objectContaining({
        id: 'cardActivationTokens:t-pending',
        kind: 'partial-unique',
        existingId: 't-live'
      })
    ])
  })

  it('flags a backup primary address when the account already has a different primary here', async () => {
    backupDb({
      users: [row.user('u1')],
      lightningAddresses: [
        row.lightningAddress('alice', 'u1', { isPrimary: true })
      ]
    })

    const plan = await analyzeBackup(
      parsedBackup(['core'], {
        lightningAddresses: [
          row.lightningAddress('bob', 'u1', { isPrimary: true }),
          row.lightningAddress('carol', 'u1')
        ]
      })
    )

    expect(plan.tables.lightningAddresses!.counts).toMatchObject({
      new: 1,
      conflicting: 1
    })
    expect(plan.tables.lightningAddresses!.conflicts[0]).toMatchObject({
      id: 'lightningAddresses:bob',
      kind: 'partial-unique',
      existingId: 'alice',
      importsEvenOnSkip: true
    })
  })
})

describe('analyzeBackup — warnings shown above the review step', () => {
  const settingsArchive = (manifest = {}) =>
    parsedBackup(['settings'], { settings: [] }, manifest)

  it('stays quiet when the archive matches this app version and schema', async () => {
    backupDb()
    queryRaw.mockResolvedValue([{ migration_name: '20260101_init' }])

    const plan = await analyzeBackup(
      settingsArchive({
        appVersion: packageJson.version,
        prismaMigration: '20260101_init'
      })
    )

    expect(plan.warnings).toEqual([])
  })

  it('warns that a table truncated at export time is not a complete copy', async () => {
    backupDb()

    const plan = await analyzeBackup(
      parsedBackup(
        ['activityLogs'],
        { activityLogs: [] },
        {
          appVersion: packageJson.version,
          tables: {
            activityLogs: { count: 0, sha256: 'unused', truncated: true }
          }
        }
      )
    )

    expect(plan.warnings).toEqual([
      expect.stringMatching(/activity log data was truncated/)
    ])
  })

  it('warns when the archive was made on another app version', async () => {
    backupDb()

    const plan = await analyzeBackup(settingsArchive({ appVersion: '0.0.1' }))

    expect(plan.warnings).toEqual([
      `This backup was made on app version 0.0.1; this instance runs ${packageJson.version}.`
    ])
  })

  it('warns when the archive was made on a different database schema', async () => {
    backupDb()
    queryRaw.mockResolvedValue([{ migration_name: '20260601_new' }])

    const plan = await analyzeBackup(
      settingsArchive({
        appVersion: packageJson.version,
        prismaMigration: '20260101_old'
      })
    )

    expect(plan.warnings).toEqual([
      expect.stringContaining('backup: 20260101_old, here: 20260601_new')
    ])
  })

  it('does not block or warn about the schema when this instance cannot read its migration history', async () => {
    backupDb()
    queryRaw.mockRejectedValue(new Error('relation does not exist'))

    const plan = await analyzeBackup(
      settingsArchive({
        appVersion: packageJson.version,
        prismaMigration: '20260101_old'
      })
    )

    expect(plan.warnings).toEqual([])
  })
})
