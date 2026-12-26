import { describe, it, expect, vi, beforeEach } from 'vitest'
import { unzipSync } from 'fflate'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, row } from '@/tests/helpers/backup-db'

// What these tests protect: what an archive contains and what it leaves out.
// It is the only copy of the instance a restore will have, and it carries
// wallet secrets, so both directions matter.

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

import { buildBackup, latestMigration } from '@/lib/backup/export'
import { parseBackupFile } from '@/lib/backup/archive'
import { BACKUP_TABLE_ORDER } from '@/lib/backup/tables'
import { utf8Decode } from '@/lib/backup/serialize'
import { encryptRemoteWalletEnvelope } from '@/lib/wallet/remote-wallet-vault-core'
import {
  backupCategoryEnum,
  type BackupExportRequest
} from '@/lib/validation/schemas'

const queryRaw = prismaMock.$queryRaw as unknown as ReturnType<typeof vi.fn>
const defaults: BackupExportRequest['options'] = { activityLogLimit: 100_000 }

const parse = (buffer: Buffer, password?: string) =>
  parseBackupFile(new File([new Uint8Array(buffer)], 'backup.zip'), password)

beforeEach(() => {
  resetPrismaMock()
})

describe('buildBackup — what the archive includes and excludes', () => {
  it('a full export carries exactly the 13 backup tables, a manifest and the secrets warning', async () => {
    backupDb()

    const { buffer } = await buildBackup(backupCategoryEnum.options, defaults)
    const files = unzipSync(new Uint8Array(buffer))

    expect(Object.keys(files).sort()).toEqual(
      [
        ...BACKUP_TABLE_ORDER.map(table => `tables/${table}.ndjson`),
        'manifest.json',
        'README.txt'
      ].sort()
    )
    expect(utf8Decode(files['README.txt'])).toContain('SENSITIVE DATA')
  })

  it('reads and ships only the selected categories: a settings export holds no account data', async () => {
    backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w1', 'u1')],
      settings: [row.setting('domain', 'example.com')]
    })

    const { buffer, manifest } = await buildBackup(['settings'], defaults)
    const files = unzipSync(new Uint8Array(buffer))

    expect(Object.keys(manifest.tables)).toEqual([
      'settings',
      'proxyServiceConfig'
    ])
    expect(Object.keys(files).filter(f => f.startsWith('tables/'))).toEqual([
      'tables/settings.ndjson',
      'tables/proxyServiceConfig.ndjson'
    ])
    expect(
      Buffer.from(files['tables/settings.ndjson']).toString()
    ).not.toContain('pubkey-u1')
  })

  it('includes the secret columns a restore needs: card keys, one-time codes and preimages', async () => {
    backupDb({
      cardDesigns: [row.cardDesign('d1')],
      ntag424s: [row.ntag424('chip-1')],
      cards: [
        row.card('c1', 'd1', { otc: 'otc-secret', writeToken: 'wt-secret' })
      ],
      invoices: [row.invoice('i1')]
    })

    const parsed = await parse(
      (await buildBackup(['core', 'invoices'], defaults)).buffer
    )

    expect(parsed.tables.ntag424s![0]).toMatchObject({
      k0: 'k0-chip-1',
      k4: 'k4-chip-1'
    })
    expect(parsed.tables.cards![0]).toMatchObject({
      otc: 'otc-secret',
      writeToken: 'wt-secret'
    })
    expect(parsed.tables.invoices![0]).toMatchObject({
      preimage: 'preimage-i1'
    })
  })

  it('ships wallet secrets readable on another instance: NWC decrypted, other configs untouched', async () => {
    backupDb({
      users: [row.user('u1')],
      remoteWallets: [
        row.remoteWallet('w-nwc', 'u1', {
          type: 'NWC',
          config: {
            connectionString: encryptRemoteWalletEnvelope(
              'nostr+walletconnect://x?secret=s',
              'w-nwc',
              VAULT_SECRET
            )
          },
          nwcConfigEncryptedAt: new Date()
        }),
        row.remoteWallet('w-lnd', 'u1')
      ]
    })

    const parsed = await parse((await buildBackup(['core'], defaults)).buffer)

    expect(parsed.tables.remoteWallets).toEqual([
      expect.objectContaining({
        id: 'w-nwc',
        config: { connectionString: 'nostr+walletconnect://x?secret=s' },
        nwcConfigEncryptedAt: null
      }),
      expect.objectContaining({
        id: 'w-lnd',
        config: { macaroon: 'macaroon-w-lnd' }
      })
    ])
  })

  it('with a password, the archive cannot be opened without it', async () => {
    backupDb({ settings: [row.setting('domain', 'example.com')] })

    const { buffer } = await buildBackup(['settings'], defaults, 'hunter2')

    expect(() => unzipSync(new Uint8Array(buffer))).toThrow()
    await expect(parse(buffer)).rejects.toMatchObject({
      code: 'BACKUP_PASSWORD_REQUIRED'
    })
  })
})

describe('buildBackup — failures', () => {
  it('produces no archive, and names the table, when a wallet secret cannot be read', async () => {
    backupDb({
      users: [row.user('u1')],
      remoteWallets: [row.remoteWallet('w1', 'u1', { type: 'NWC', config: {} })]
    })

    await expect(buildBackup(['core'], defaults)).rejects.toThrow(
      'Backup export failed on table "remoteWallets": NWC remote wallet config has no connectionString'
    )
  })

  it('produces no archive when a wallet was encrypted under another vault key', async () => {
    backupDb({
      users: [row.user('u1')],
      remoteWallets: [
        row.remoteWallet('w1', 'u1', {
          type: 'NWC',
          config: {
            connectionString: encryptRemoteWalletEnvelope(
              'nostr+walletconnect://x',
              'w1',
              'another-instance-vault-secret-0123456789'
            )
          }
        })
      ]
    })

    await expect(buildBackup(['core'], defaults)).rejects.toMatchObject({
      statusCode: 500,
      message: expect.stringContaining('table "remoteWallets"')
    })
  })

  it('names the table even when the database driver rejects with a bare string', async () => {
    backupDb()
    vi.mocked(prismaMock.settings.findMany).mockRejectedValue('socket closed')

    await expect(buildBackup(['settings'], defaults)).rejects.toThrow(
      'Backup export failed on table "settings": socket closed'
    )
  })
})

describe('buildBackup — activity log bounds', () => {
  const logs = () => [
    row.activityLog('old', { createdAt: '2026-01-01T00:00:00.000Z' }),
    row.activityLog('mid', { createdAt: '2026-02-01T00:00:00.000Z' }),
    row.activityLog('new', { createdAt: '2026-03-01T00:00:00.000Z' })
  ]

  it('caps the export at the limit, keeps the newest rows and marks the table truncated', async () => {
    backupDb({ activityLogs: logs() })

    const { buffer, manifest } = await buildBackup(['activityLogs'], {
      activityLogLimit: 2
    })
    const parsed = await parse(buffer)

    expect(manifest.tables.activityLogs).toMatchObject({
      count: 2,
      truncated: true
    })
    expect(
      (parsed.tables.activityLogs as { id: string }[]).map(r => r.id)
    ).toEqual(['new', 'mid'])
  })

  it('does not mark the table truncated when every row fits', async () => {
    backupDb({ activityLogs: logs() })

    const { manifest } = await buildBackup(['activityLogs'], {
      activityLogLimit: 3
    })

    expect(manifest.tables.activityLogs!.count).toBe(3)
    expect(manifest.tables.activityLogs).not.toHaveProperty('truncated')
  })

  it('exports only the logs written since the requested date', async () => {
    backupDb({ activityLogs: logs() })

    const { buffer, manifest } = await buildBackup(['activityLogs'], {
      activityLogLimit: 100,
      activityLogSince: '2026-02-01T00:00:00.000Z'
    })
    const parsed = await parse(buffer)

    expect(
      (parsed.tables.activityLogs as { id: string }[]).map(r => r.id)
    ).toEqual(['new', 'mid'])
    expect(manifest.tables.activityLogs).not.toHaveProperty('truncated')
  })
})

describe('latestMigration — the schema stamp in the manifest', () => {
  it('stamps the archive with the latest applied migration', async () => {
    backupDb()
    queryRaw.mockResolvedValue([{ migration_name: '20260601_latest' }])

    const { manifest } = await buildBackup(['settings'], defaults)

    expect(manifest.prismaMigration).toBe('20260601_latest')
  })

  it('answers null when no migration has finished', async () => {
    queryRaw.mockResolvedValue([])

    expect(await latestMigration()).toBeNull()
  })

  it('still exports, with a null stamp, when the migration history cannot be read', async () => {
    backupDb({ settings: [row.setting('domain', 'example.com')] })
    queryRaw.mockRejectedValue(
      new Error('relation "_prisma_migrations" does not exist')
    )

    const { manifest } = await buildBackup(['settings'], defaults)

    expect(manifest.prismaMigration).toBeNull()
    expect(manifest.tables.settings!.count).toBe(1)
  })
})
