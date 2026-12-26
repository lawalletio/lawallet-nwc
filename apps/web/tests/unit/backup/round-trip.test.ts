import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  backupDb,
  parsedBackup,
  row,
  type Tables
} from '@/tests/helpers/backup-db'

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
import { receiptPubkey } from '@/lib/proxy/nostr'
import { decryptProxySecret, encryptProxySecret } from '@/lib/proxy/vault'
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

  // A row schema strips every column it does not list, and a restore then
  // silently resets that column. A column left out on purpose goes here, with
  // the reason; anything else must have a row-schema key.
  const NOT_BACKED_UP: Partial<
    Record<BackupTableName, Record<string, string>>
  > = {}

  it('every column of a backed-up table has a row-schema key, or a stated reason not to', () => {
    const dropped: Record<string, string[]> = {}
    for (const desc of Object.values(TABLE_DESCRIPTORS)) {
      const model = Prisma.dmmf.datamodel.models.find(
        m => m.name[0].toLowerCase() + m.name.slice(1) === desc.model
      )!
      const known = [
        ...Object.keys(
          (ROW_SCHEMAS[desc.name] as unknown as { shape: object }).shape
        ),
        ...Object.keys(NOT_BACKED_UP[desc.name] ?? {})
      ]
      const missing = model.fields
        .filter(f => f.kind !== 'object' && !known.includes(f.name))
        .map(f => f.name)
      if (missing.length > 0) dropped[desc.name] = missing
    }

    expect(dropped).toEqual({})
  })

  it('restores an account with the security settings it was exported with', async () => {
    const settings = {
      cardRecoveryEnabled: false,
      cardBalanceShared: false,
      allowVouchers: true,
      voucherDepositPolicy: 'ALLOWLIST',
      voucherSenderAllowlist: ['a'.repeat(64)],
      currencyPrefs: { display: 'ARS' },
      pollsDismissedAt: '2026-02-02T00:00:00.000Z'
    }

    const { db } = await exportThenRestore({
      users: [row.user('u1', settings)]
    })

    expect(plain(db.rows.users[0])).toMatchObject(settings)
  })

  it('restores a card-recovery token as a recovery token', async () => {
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

  it('restores an invoice with its wallet link, zap data and settlement polling state', async () => {
    const zap = {
      remoteWalletId: 'w1',
      zapRequest: { kind: 9734 },
      zapRequestJson: '{"kind":9734}',
      zapReceipt: { kind: 9735 },
      zapReceiptJson: '{"kind":9735}',
      zapReceiptEventId: 'e'.repeat(64),
      zapReceiptPublishedAt: '2026-02-02T00:00:00.000Z',
      zapReceiptError: null,
      zapReceiptNextRetryAt: null,
      settlementNextPollAt: '2026-02-03T00:00:00.000Z',
      settlementPollAttempts: 4
    }

    const { db } = await exportThenRestore({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w1', 'u1')],
      invoices: [row.invoice('i1', { userId: 'u1', ...zap })]
    })

    expect(plain(db.rows.invoices[0])).toMatchObject(zap)
  })

  it('restores a wallet with why it was archived and an address with its alias protocols', async () => {
    const wallet = {
      status: 'DEAD',
      diedAt: '2026-02-02T00:00:00.000Z',
      diedReason: 'unresponsive',
      lastBalanceSats: 2100,
      lastBalanceAt: '2026-02-01T00:00:00.000Z'
    }
    const aliasProtocols = { lnurl: true, bolt12: false }

    const { db } = await exportThenRestore({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w1', 'u1', wallet)],
      lightningAddresses: [
        row.lightningAddress('alice', 'u1', { aliasProtocols })
      ]
    })

    expect(plain(db.rows.remoteWallets[0])).toMatchObject(wallet)
    expect(db.rows.lightningAddresses[0].aliasProtocols).toEqual(aliasProtocols)
  })

  it('carries the LUD-16 proxy configuration across: secrets opened for the archive, sealed again on arrival', async () => {
    const nsec = 'b'.repeat(64)
    const pubkey = receiptPubkey(nsec)
    const PROXY_NWC = `nostr+walletconnect://${'c'.repeat(64)}?relay=wss%3A%2F%2Frelay.test&secret=${'d'.repeat(64)}`
    const { db } = await exportThenRestore({
      proxyServiceConfig: [
        row.proxyConfig({
          feeBps: 120,
          receiptPubkey: pubkey,
          balanceMsats: BigInt(21000),
          nwcCiphertext: encryptProxySecret(PROXY_NWC, 'default', 'nwc'),
          receiptNsecCiphertext: encryptProxySecret(
            nsec,
            'default',
            'receipt-nsec'
          )
        })
      ]
    })

    const stored = db.rows.proxyServiceConfig[0]
    expect(stored).toMatchObject({
      id: 'default',
      enabled: true,
      feeBps: 120,
      receiptPubkey: pubkey,
      balanceMsats: BigInt(21000)
    })
    expect(
      decryptProxySecret(stored.nwcCiphertext as Uint8Array, 'default', 'nwc')
    ).toBe(PROXY_NWC)
    expect(
      decryptProxySecret(
        stored.receiptNsecCiphertext as Uint8Array,
        'default',
        'receipt-nsec'
      )
    ).toBe(nsec)
  })
})

describe('an archive made before a column existed', () => {
  // `row.user()` is what such an archive holds: none of the later columns.
  const restore = async (target: Tables, mode: 'merge' | 'replace') => {
    const db = backupDb(target)
    await applyBackup(
      parsedBackup(['core'], { users: [row.user('u1', { role: 'ADMIN' })] }),
      backupImportRequestSchema.parse({
        mode,
        perConflict: [{ id: 'users:u1', strategy: 'overwrite' }]
      })
    )
    return db.rows.users[0]
  }

  it('still restores, and leaves the column out of the insert so the database default applies', async () => {
    const stored = await restore({}, 'replace')

    expect(stored.role).toBe('ADMIN')
    for (const column of [
      'cardRecoveryEnabled',
      'voucherDepositPolicy',
      'voucherSenderAllowlist',
      'currencyPrefs'
    ]) {
      expect(stored, column).not.toHaveProperty(column)
    }
  })

  it('overwriting a live account from it keeps the settings the archive knows nothing about', async () => {
    const stored = await restore(
      { users: [row.user('u1', { cardRecoveryEnabled: false })] },
      'merge'
    )

    expect(stored).toMatchObject({ role: 'ADMIN', cardRecoveryEnabled: false })
  })
})
