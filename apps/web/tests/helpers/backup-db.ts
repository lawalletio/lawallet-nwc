import { vi, type Mock } from 'vitest'
import { zipSync } from 'fflate'
import { prismaMock } from '@/tests/helpers/prisma-mock'
import { TABLE_DESCRIPTORS, pkKey } from '@/lib/backup/tables'
import { sha256, toNdjson, utf8Encode } from '@/lib/backup/serialize'
import {
  BACKUP_SCHEMA_VERSION,
  type BackupCategory,
  type BackupManifest,
  type BackupTableName
} from '@/lib/validation/schemas'
import type { ParsedBackup } from '@/lib/backup/archive'

export type Row = Record<string, unknown>
export type Tables = Partial<Record<BackupTableName, Row[]>>

type ReadArgs = {
  where?: Row
  orderBy?: { createdAt?: 'asc' | 'desc' }
  take?: number
}
type Identity = {
  pubkey: string
  userId: string
  isPrimary: boolean
  label: string | null
}
type TxModel = Record<
  'findMany' | 'findFirst' | 'create' | 'update' | 'upsert' | 'deleteMany',
  Mock
>

const TABLE_NAMES = Object.keys(TABLE_DESCRIPTORS) as BackupTableName[]
const WRITE_METHODS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany'
] as const

/** The subset of Prisma `where` the backup engine issues. */
function matches(row: Row, where?: Row): boolean {
  if (!where) return true
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Row[]).every(w => matches(row, w))
    if (key === 'OR') return (cond as Row[]).some(w => matches(row, w))
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const op = cond as { in?: unknown[]; gte?: Date }
      if (op.in) return op.in.includes(row[key])
      if (op.gte) return new Date(row[key] as string | Date) >= op.gte
      // Compound primary key: `{ npub_kind: { npub, kind } }`.
      return matches(row, cond as Row)
    }
    return row[key] === cond
  })
}

function read(rows: Row[], args?: ReadArgs): Row[] {
  let out = rows.filter(r => matches(r, args?.where))
  if (args?.orderBy?.createdAt === 'desc') {
    out = [...out].sort(
      (a, b) =>
        +new Date(b.createdAt as string) - +new Date(a.createdAt as string)
    )
  }
  if (args?.take) out = out.slice(0, args.take)
  return out.map(r => ({ ...r }))
}

function copy(tables: Tables): Record<BackupTableName, Row[]> {
  return Object.fromEntries(
    TABLE_NAMES.map(name => [name, (tables[name] ?? []).map(r => ({ ...r }))])
  ) as Record<BackupTableName, Row[]>
}

/**
 * In-memory tables behind prismaMock for the backup engine, keyed by backup
 * table name.
 *
 * - `prisma.<model>.findMany` reads the committed rows (`db.rows`).
 * - An interactive `$transaction` hands the callback `db.tx`, which works on a
 *   copy that replaces `db.rows` only when the callback resolves: a failure
 *   mid-restore leaves the committed rows untouched, as Postgres does.
 * - Writes on `prisma.<model>` outside a transaction stay bare spies, so a
 *   restore that bypassed its transaction is caught by `writesOutsideTx()`.
 *
 * Call after `resetPrismaMock()`. Make a write fail with
 * `db.tx.<model>.create.mockRejectedValueOnce(...)`.
 */
export function backupDb(initial: Tables = {}) {
  const db = {
    rows: copy(initial),
    /** `${op}:${table}` for every write issued, committed or not, in order. */
    writes: [] as string[],
    transactions: 0,
    /** Primary Nostr identities: no backup table, written with the users. */
    identities: [] as Identity[],
    tx: {} as Record<string, TxModel>,
    /** Write calls made on the root client instead of a transaction. */
    writesOutsideTx(): number {
      return TABLE_NAMES.flatMap(name =>
        WRITE_METHODS.map(
          method =>
            (prismaMock as unknown as Record<string, Record<string, Mock>>)[
              TABLE_DESCRIPTORS[name].model
            ][method].mock.calls.length
        )
      ).reduce((a, b) => a + b, 0)
    }
  }
  let working = db.rows

  for (const name of TABLE_NAMES) {
    const desc = TABLE_DESCRIPTORS[name]
    const find = (where?: Row) => working[name].filter(r => matches(r, where))
    db.tx[desc.model] = {
      findMany: vi.fn(async (args?: ReadArgs) => read(working[name], args)),
      findFirst: vi.fn(
        async (args?: ReadArgs) => read(working[name], args)[0] ?? null
      ),
      create: vi.fn(async ({ data }: { data: Row }) => {
        if (working[name].some(r => pkKey(desc, r) === pkKey(desc, data))) {
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002'
          })
        }
        working[name].push({ ...data })
        db.writes.push(`create:${name}`)
        return data
      }),
      update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = find(where)[0]
        Object.assign(row, data)
        db.writes.push(`update:${name}`)
        return row
      }),
      upsert: vi.fn(async (args: { where: Row; create: Row; update: Row }) => {
        const row = find(args.where)[0]
        if (row) Object.assign(row, args.update)
        else working[name].push({ ...args.create })
        db.writes.push(`upsert:${name}`)
        return row ?? args.create
      }),
      deleteMany: vi.fn(async () => {
        const count = working[name].length
        working[name] = []
        db.writes.push(`deleteMany:${name}`)
        return { count }
      })
    }
    ;(prismaMock as unknown as Record<string, Record<string, Mock>>)[
      desc.model
    ].findMany.mockImplementation(async (args?: ReadArgs) =>
      read(db.rows[name], args)
    )
  }

  ;(db.tx as Record<string, unknown>).nostrIdentity = {
    findMany: vi.fn(async () => db.identities.filter(i => i.label !== null)),
    // Deleting the users cascades into their identities.
    createMany: vi.fn(async ({ data }: { data: Identity[] }) => {
      const userIds = new Set(working.users.map(u => u.id))
      db.identities = db.identities.filter(i => userIds.has(i.userId))
      const taken = new Set(db.identities.map(i => i.pubkey))
      const added = data.filter(i => !taken.has(i.pubkey))
      db.identities.push(...added)
      return { count: added.length }
    })
  }

  // Taking the proxy lock, and what a transaction counts once it holds it.
  Object.assign(db.tx, {
    $executeRaw: vi.fn(async () => 0),
    proxyPayment: {
      count: vi.fn((args: never) => prismaMock.proxyPayment.count(args))
    },
    proxyInvoiceIntent: {
      count: vi.fn((args: never) => prismaMock.proxyInvoiceIntent.count(args))
    }
  })

  // No proxy payment or invoice in flight unless a test says so.
  vi.mocked(prismaMock.proxyPayment.count).mockResolvedValue(0)
  vi.mocked(prismaMock.proxyInvoiceIntent.count).mockResolvedValue(0)
  vi.mocked(prismaMock.invoice.count).mockResolvedValue(0)
  ;(prismaMock.$transaction as unknown as Mock).mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) => {
      db.transactions++
      const staged = copy(db.rows)
      working = staged
      try {
        const out = await fn(db.tx)
        db.rows = staged
        return out
      } finally {
        working = db.rows
      }
    }
  )

  return db
}

const T = '2026-01-01T00:00:00.000Z'

/**
 * Schema-valid archive rows (dates as the ISO strings NDJSON carries). The same
 * object seeded into `backupDb` compares as "identical" to its archive twin.
 */
export const row = {
  user: (id: string, over: Row = {}): Row => ({
    id,
    pubkey: `pubkey-${id}`,
    createdAt: T,
    role: 'USER',
    relays: null,
    relaysUpdatedAt: null,
    lastRelayFetchAttemptAt: null,
    ...over
  }),
  cardDesign: (id: string, over: Row = {}): Row => ({
    id,
    imageUrl: 'https://img.test/card.png',
    description: 'design',
    createdAt: T,
    archivedAt: null,
    userId: null,
    ...over
  }),
  ntag424: (cid: string, over: Row = {}): Row => ({
    cid,
    k0: `k0-${cid}`,
    k1: `k1-${cid}`,
    k2: `k2-${cid}`,
    k3: `k3-${cid}`,
    k4: `k4-${cid}`,
    ctr: 0,
    createdAt: T,
    userId: null,
    ...over
  }),
  remoteWallet: (id: string, userId: string, over: Row = {}): Row => ({
    id,
    userId,
    name: `wallet-${id}`,
    type: 'LND',
    config: { macaroon: `macaroon-${id}` },
    status: 'ACTIVE',
    isDefault: false,
    createdAt: T,
    updatedAt: T,
    nwcConfigEncryptedAt: null,
    custody: 'BOTH',
    diedAt: null,
    ...over
  }),
  lightningAddress: (
    username: string,
    userId: string,
    over: Row = {}
  ): Row => ({
    username,
    userId,
    mode: 'IDLE',
    redirect: null,
    remoteWalletId: null,
    isPrimary: false,
    silentPaymentAddress: null,
    bolt12Offer: null,
    usdtPolygonAddress: null,
    createdAt: T,
    updatedAt: T,
    ...over
  }),
  card: (id: string, designId: string, over: Row = {}): Row => ({
    id,
    designId,
    ntag424Cid: null,
    createdAt: T,
    title: null,
    lastUsedAt: null,
    userId: null,
    username: null,
    otc: null,
    remoteWalletId: null,
    kind: 'SIMPLE',
    writeToken: null,
    writeTokenExpiresAt: null,
    blockedAt: null,
    disabledAt: null,
    ...over
  }),
  activationToken: (id: string, cardId: string, over: Row = {}): Row => ({
    id,
    cardId,
    qrKind: 'ONE_TIME',
    status: 'PENDING',
    qrPayload: `payload-${id}`,
    issuedByUserId: null,
    expiresAt: null,
    claimedAt: null,
    claimedByUserId: null,
    createdAt: T,
    ...over
  }),
  invoice: (id: string, over: Row = {}): Row => ({
    id,
    bolt11: `lnbc-${id}`,
    paymentHash: `hash-${id}`,
    amountSats: 21,
    amountMsats: null,
    description: '',
    purpose: 'LUD16_PAYMENT',
    metadata: null,
    status: 'PAID',
    preimage: `preimage-${id}`,
    userId: null,
    expiresAt: T,
    paidAt: T,
    createdAt: T,
    ...over
  }),
  /** The singleton LUD-16 proxy configuration; both secrets as plaintext. */
  proxyConfig: (over: Row = {}): Row => ({
    id: 'default',
    enabled: true,
    feeBps: 50,
    walletId: '__lawallet_proxy__',
    nwcCiphertext: null,
    receiptNsecCiphertext: null,
    receiptPubkey: null,
    capabilities: null,
    balanceMsats: null,
    lastProbeAt: null,
    lastProbeError: null,
    lastListenerSeenAt: null,
    lastCronAt: null,
    archivedAt: null,
    archivedReason: null,
    createdAt: T,
    updatedAt: T,
    ...over
  }),
  activityLog: (id: string, over: Row = {}): Row => ({
    id,
    createdAt: T,
    category: 'SERVER',
    level: 'INFO',
    event: 'server.test',
    message: `log ${id}`,
    reqId: null,
    userId: null,
    metadata: null,
    ...over
  }),
  setting: (name: string, value: string): Row => ({
    name,
    value,
    createdAt: T,
    updatedAt: T
  }),
  profile: (npub: string, over: Row = {}): Row => ({
    npub,
    pubkey: `pubkey-${npub}`,
    name: null,
    displayName: null,
    about: null,
    nip05: null,
    lud16: null,
    website: null,
    pictureUrl: null,
    bannerUrl: null,
    kind0CreatedAt: null,
    rawMetadata: null,
    fetchedAt: null,
    lastFetchAttemptAt: null,
    lastFetchError: null,
    createdAt: T,
    updatedAt: T,
    ...over
  }),
  profileImage: (npub: string, kind: string, over: Row = {}): Row => ({
    npub,
    kind,
    remoteUrl: `https://img.test/${npub}-${kind}.png`,
    cachePath: null,
    contentType: null,
    byteSize: null,
    sha256: null,
    cachedAt: null,
    failedAt: null,
    lastError: null,
    createdAt: T,
    updatedAt: T,
    ...over
  }),
  pluginRecord: (id: string, over: Row = {}): Row => ({
    id,
    pluginId: 'plugin',
    kind: 'kind',
    key: `key-${id}`,
    data: { enabled: true },
    createdAt: T,
    updatedAt: T,
    ...over
  })
}

function manifestFor(
  categories: BackupCategory[],
  tables: BackupManifest['tables'],
  over: Partial<BackupManifest>
): BackupManifest {
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion: '1.0.0-test',
    prismaMigration: null,
    exportedAt: T,
    encrypted: false,
    categories,
    tables,
    ...over
  }
}

/** An archive as `parseBackupFile` hands it to analyze/import (rows unvalidated). */
export function parsedBackup(
  categories: BackupCategory[],
  tables: Partial<Record<BackupTableName, unknown[]>>,
  manifest: Partial<BackupManifest> = {}
): ParsedBackup {
  const meta: BackupManifest['tables'] = {}
  for (const [name, rows] of Object.entries(tables)) {
    meta[name as BackupTableName] = { count: rows!.length, sha256: 'unused' }
  }
  return { manifest: manifestFor(categories, meta, manifest), tables }
}

/** The bytes of an unencrypted archive with correct counts and checksums. */
export function backupZip(
  categories: BackupCategory[],
  tables: Record<string, unknown[]>,
  manifest: Partial<BackupManifest> = {}
): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  const meta: Record<string, { count: number; sha256: string }> = {}
  for (const [name, rows] of Object.entries(tables)) {
    const bytes = utf8Encode(toNdjson(rows))
    files[`tables/${name}.ndjson`] = bytes
    meta[name] = { count: rows.length, sha256: sha256(bytes) }
  }
  files['manifest.json'] = utf8Encode(
    JSON.stringify(
      manifestFor(categories, meta as BackupManifest['tables'], manifest)
    )
  )
  return zipSync(files)
}

/** A multipart upload body for the analyze/import routes. */
export function uploadForm(
  bytes: Uint8Array | null,
  fields: Record<string, string> = {}
): FormData {
  const form = new FormData()
  if (bytes)
    form.append('file', new File([new Uint8Array(bytes)], 'backup.zip'))
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  return form
}
