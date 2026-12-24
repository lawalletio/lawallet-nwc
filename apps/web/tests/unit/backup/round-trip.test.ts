import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, row, type Tables } from '@/tests/helpers/backup-db'

// What these tests protect: an instance restored from its own export holds the
// same data. Anything the archive or the row schemas leave out is lost for
// good in a replace restore, which deletes the live rows first.

const VAULT_SECRET = 'test-nwc-vault-secret-0123456789abcdef'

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

import { Prisma } from '@/lib/generated/prisma'
import { buildBackup } from '@/lib/backup/export'
import { parseBackupFile } from '@/lib/backup/archive'
import { applyBackup } from '@/lib/backup/import'
import { ROW_SCHEMAS } from '@/lib/backup/row-schemas'
import { TABLE_DESCRIPTORS } from '@/lib/backup/tables'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import { encryptRemoteWalletEnvelope } from '@/lib/wallet/remote-wallet-vault-core'
import {
  backupCategoryEnum,
  backupImportRequestSchema,
  type BackupTableName
} from '@/lib/validation/schemas'

const NWC = 'nostr+walletconnect://relay.test?secret=topsecret'

/** Exports `source`, then replace-restores the archive onto `target`. */
async function exportThenRestore(source: Tables, target: Tables = {}) {
  backupDb(source)
  const { buffer } = await buildBackup(backupCategoryEnum.options, {
    activityLogLimit: 100_000
  })
  const parsed = await parseBackupFile(
    new File([new Uint8Array(buffer)], 'backup.zip')
  )
  const db = backupDb(target)
  const result = await applyBackup(
    parsed,
    backupImportRequestSchema.parse({ mode: 'replace' })
  )
  return { db, result }
}

/** Dates back to the ISO strings the seed rows use. */
const plain = (rows: unknown) => JSON.parse(JSON.stringify(rows))

beforeEach(() => {
  resetPrismaMock()
})

describe('backup round trip — export, then replace-restore', () => {
  it('puts back every row of the core, settings and plugin tables, replacing what was there', async () => {
    const source: Tables = {
      users: [row.user('u1', { role: 'ADMIN' }), row.user('u2')],
      cardDesigns: [row.cardDesign('d1', { userId: 'u1' })],
      ntag424s: [row.ntag424('chip-1', { userId: 'u2' })],
      remoteWallets: [row.remoteWallet('w1', 'u1', { isDefault: true })],
      lightningAddresses: [
        row.lightningAddress('alice', 'u1', {
          isPrimary: true,
          remoteWalletId: 'w1'
        })
      ],
      cards: [
        row.card('c1', 'd1', {
          ntag424Cid: 'chip-1',
          userId: 'u2',
          otc: 'otc-1'
        })
      ],
      cardActivationTokens: [row.activationToken('t1', 'c1')],
      settings: [row.setting('domain', 'example.com')],
      pluginRecords: [row.pluginRecord('p1')]
    }

    const { db, result } = await exportThenRestore(source, {
      users: [row.user('stale')],
      settings: [row.setting('domain', 'stale.test')]
    })

    for (const table of Object.keys(source) as BackupTableName[]) {
      expect(plain(db.rows[table]), table).toEqual(source[table])
    }
    expect(result.hadErrors).toBe(false)
  })

  it('carries an NWC wallet across: decrypted for the archive, re-encrypted on arrival', async () => {
    const { db } = await exportThenRestore({
      users: [row.user('u1')],
      remoteWallets: [
        row.remoteWallet('w1', 'u1', {
          type: 'NWC',
          custody: 'BACKEND',
          config: {
            connectionString: encryptRemoteWalletEnvelope(
              NWC,
              'w1',
              VAULT_SECRET
            )
          }
        })
      ]
    })

    const stored = db.rows.remoteWallets[0]
    expect(stored.custody).toBe('BACKEND')
    expect(JSON.stringify(stored)).not.toContain('topsecret')
    expect(decryptRemoteWalletConfig('w1', 'NWC', stored.config)).toEqual({
      connectionString: NWC
    })
  })

  // BUG: the row schemas strip every column they do not list, so a restore
  // silently resets those columns to their defaults. Every stored column of a
  // backed-up model should have a row-schema key.
  it.fails('every column of a backed-up table survives the row schema', () => {
    const dropped: Record<string, string[]> = {}
    for (const desc of Object.values(TABLE_DESCRIPTORS)) {
      const model = Prisma.dmmf.datamodel.models.find(
        m => m.name[0].toLowerCase() + m.name.slice(1) === desc.model
      )!
      const known = Object.keys(
        (ROW_SCHEMAS[desc.name] as unknown as { shape: object }).shape
      )
      const missing = model.fields
        .filter(f => f.kind !== 'object' && !known.includes(f.name))
        .map(f => f.name)
      if (missing.length > 0) dropped[desc.name] = missing
    }

    expect(dropped).toEqual({})
  })

  // BUG (same cause): the account comes back with card recovery re-enabled
  // and its voucher deposit policy reopened to anyone.
  it.fails(
    'restores an account with the security settings it was exported with',
    async () => {
      const settings = {
        cardRecoveryEnabled: false,
        cardBalanceShared: false,
        voucherDepositPolicy: 'ALLOWLIST',
        voucherSenderAllowlist: ['a'.repeat(64)]
      }

      const { db } = await exportThenRestore({
        users: [row.user('u1', settings)]
      })

      expect(db.rows.users[0]).toMatchObject(settings)
    }
  )

  // BUG (same cause): `purpose` falls back to its default, ACTIVATE.
  it.fails('restores a card-recovery token as a recovery token', async () => {
    const { db } = await exportThenRestore({
      users: [row.user('u1')],
      cardDesigns: [row.cardDesign('d1')],
      cards: [row.card('c1', 'd1')],
      cardActivationTokens: [
        row.activationToken('t1', 'c1', {
          purpose: 'RECOVER',
          recoverFromUserId: 'u1'
        })
      ]
    })

    expect(db.rows.cardActivationTokens[0]).toMatchObject({
      purpose: 'RECOVER',
      recoverFromUserId: 'u1'
    })
  })
})
