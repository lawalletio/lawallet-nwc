import { zipSync } from 'fflate'
import { prisma } from '@/lib/prisma'
import {
  BACKUP_SCHEMA_VERSION,
  type BackupCategory,
  type BackupExportRequest,
  type BackupManifest,
  type BackupTableName
} from '@/lib/validation/schemas'
import { TABLE_DESCRIPTORS, resolveTables } from '@/lib/backup/tables'
import {
  BACKUP_README,
  sha256,
  toNdjson,
  utf8Encode
} from '@/lib/backup/serialize'
import { encryptArchive } from '@/lib/backup/crypto'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import { decryptProxySecret } from '@/lib/proxy/vault'
import { InternalServerError } from '@/types/server/errors'
import packageJson from '../../package.json'

type ExportOptions = BackupExportRequest['options']

interface GatheredTable {
  rows: unknown[]
  truncated: boolean
}

/** Reads every row of a table (full, un-redacted — secrets included). */
async function gatherTable(
  table: BackupTableName,
  options: ExportOptions
): Promise<GatheredTable> {
  // Large, append-only table: bound by recency + a hard cap so a huge history
  // can't blow memory or the response size. `take: limit + 1` detects overflow.
  if (table === 'activityLogs') {
    const where = options.activityLogSince
      ? { createdAt: { gte: new Date(options.activityLogSince) } }
      : undefined
    const rows = await prisma.activityLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: options.activityLogLimit + 1
    })
    const truncated = rows.length > options.activityLogLimit
    return {
      rows: truncated ? rows.slice(0, options.activityLogLimit) : rows,
      truncated
    }
  }

  const delegate = prisma[
    TABLE_DESCRIPTORS[table].model as keyof typeof prisma
  ] as {
    findMany: (args?: unknown) => Promise<unknown[]>
  }
  const rows = await delegate.findMany()
  if (table === 'remoteWallets') {
    return {
      rows: rows.map(raw => {
        const row = raw as {
          id: string
          type: 'NWC' | 'LND' | 'CLN' | 'BTCPAY'
          config: unknown
        }
        return {
          ...(raw as Record<string, unknown>),
          // Backups are portable across installations with different vault
          // keys. The archive itself is sensitive (and should be password
          // encrypted); restore encrypts this field under the destination key.
          config: decryptRemoteWalletConfig(row.id, row.type, row.config),
          nwcConfigEncryptedAt: null
        }
      }),
      truncated: false
    }
  }
  if (table === 'proxyServiceConfig') {
    return {
      rows: rows.map(raw => {
        const row = raw as {
          id: string
          nwcCiphertext: Uint8Array | null
          receiptNsecCiphertext: Uint8Array | null
        }
        return {
          ...(raw as Record<string, unknown>),
          // Same reason as the wallets above: the archive must open under
          // another installation's vault key. Restore seals both again.
          nwcCiphertext:
            row.nwcCiphertext &&
            openProxySecret(row.nwcCiphertext, row.id, 'nwc'),
          receiptNsecCiphertext:
            row.receiptNsecCiphertext &&
            openProxySecret(row.receiptNsecCiphertext, row.id, 'receipt-nsec')
        }
      }),
      truncated: false
    }
  }
  return { rows, truncated: false }
}

/** Names the way out: the settings route accepts a new value over this one. */
function openProxySecret(
  sealed: Uint8Array,
  id: string,
  field: 'nwc' | 'receipt-nsec'
): string {
  try {
    return decryptProxySecret(sealed, id, field)
  } catch (cause) {
    const name =
      field === 'nwc' ? 'NWC connection string' : 'zap receipt signing key'
    throw new Error(
      `the LUD-16 proxy's ${name} cannot be opened with this instance's NWC_VAULT_SECRET. Enter it again in the LUD-16 proxy settings, then export.`,
      { cause }
    )
  }
}

/** Best-effort latest applied Prisma migration id, for the manifest. */
export async function latestMigration(): Promise<string | null> {
  try {
    const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL
      ORDER BY finished_at DESC
      LIMIT 1
    `
    return rows[0]?.migration_name ?? null
  } catch {
    return null
  }
}

export interface BuiltBackup {
  buffer: Buffer
  manifest: BackupManifest
  filename: string
}

/**
 * Gathers the selected categories, serializes each table to NDJSON, zips it all
 * with a manifest + README, and (when a password is given) wraps the archive in
 * an AES-256-GCM envelope. Returns the buffer plus the download filename.
 */
export async function buildBackup(
  categories: BackupCategory[],
  options: ExportOptions,
  password?: string
): Promise<BuiltBackup> {
  const tables = resolveTables(categories)
  const files: Record<string, Uint8Array> = {}
  const tableMeta: BackupManifest['tables'] = {}

  for (const table of tables) {
    let rows: unknown[], truncated: boolean, bytes: Uint8Array
    try {
      ;({ rows, truncated } = await gatherTable(table, options))
      bytes = utf8Encode(toNdjson(rows))
    } catch (error) {
      // ADMIN-only route: name the failing table + cause so the operator can
      // act on it instead of a bare "Internal server error".
      const reason = error instanceof Error ? error.message : String(error)
      throw new InternalServerError(
        `Backup export failed on table "${table}": ${reason}`,
        { cause: error }
      )
    }
    files[`tables/${table}.ndjson`] = bytes
    tableMeta[table] = {
      count: rows.length,
      sha256: sha256(bytes),
      ...(truncated ? { truncated: true } : {})
    }
  }

  const manifest: BackupManifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion: packageJson.version,
    prismaMigration: await latestMigration(),
    exportedAt: new Date().toISOString(),
    encrypted: Boolean(password),
    categories,
    tables: tableMeta
  }

  files['manifest.json'] = utf8Encode(JSON.stringify(manifest, null, 2))
  files['README.txt'] = utf8Encode(BACKUP_README)

  const zipped = zipSync(files, { level: 6 })
  let buffer: Buffer = Buffer.from(zipped)
  if (password) buffer = encryptArchive(buffer, password)

  const stamp = manifest.exportedAt.replace(/[:.]/g, '-')
  const filename = `lawallet-backup-${stamp}.zip${password ? '.enc' : ''}`

  return { buffer, manifest, filename }
}
