import { prisma } from '@/lib/prisma'
import { invalidateHotSettingsCache } from '@/lib/settings'
import {
  safeTransaction,
  wrapTransactionError,
  TransactionTimeoutError,
  TransactionConnectionError,
  type TransactionClient
} from '@/lib/prisma-transaction'
import {
  type BackupImportRequest,
  type BackupImportResult,
  type BackupResolutionStrategy,
  type BackupTableName
} from '@/lib/validation/schemas'
import {
  BACKUP_TABLE_ORDER,
  CASCADE_CHILDREN,
  type TableDescriptor,
  TABLE_DESCRIPTORS,
  fieldsKey,
  pkKey,
  resolveTables
} from '@/lib/backup/tables'
import { ROW_SCHEMAS, toPrismaData } from '@/lib/backup/row-schemas'
import {
  classifyRow,
  loadTableContext,
  type DbClient
} from '@/lib/backup/classify'
import type { ParsedBackup } from '@/lib/backup/archive'
import { encryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import {
  countOutstandingProxyPayments,
  lockProxyConfig
} from '@/lib/proxy/config'
import { normalizeNostrPrivateKey } from '@/lib/proxy/nostr'
import { encryptProxySecret } from '@/lib/proxy/vault'
import { ConflictError, ValidationError } from '@/types/server/errors'

const IMPORT_TX_TIMEOUT_MS = 60_000
const IMPORT_TX_MAX_WAIT_MS = 10_000

type Row = Record<string, unknown>
/** Prisma delegates expose create/update/upsert/deleteMany/findMany — typed loose. */
type WriteClient = Record<string, any>

interface RenameEntry {
  old: string
  userId: unknown
  next: string
}

interface MergeState {
  /** LightningAddress renames, scoped by owner, for Card.username remap. */
  renames: RenameEntry[]
  /** PKs known to exist (DB-preexisting ∪ imported) per table. */
  livePks: Partial<Record<BackupTableName, Set<string>>>
  /** Partial-unique scopes already claimed this import (`table:flag:scope`). */
  claimedScopes: Set<string>
  /** Users inserted and still without their primary Nostr identity. */
  newUsers: Row[]
}

type TableResult = NonNullable<BackupImportResult['tables'][BackupTableName]>

function emptyTableResult(): TableResult {
  return {
    imported: 0,
    skipped: 0,
    overwritten: 0,
    renamed: 0,
    deleted: 0,
    failed: 0,
    notes: []
  }
}

/**
 * Resets the per-table counters after an atomic transaction aborts so the
 * returned result describes the rolled-back outcome rather than the rows that
 * were staged inside the transaction callback. Postgres discards every
 * create/update/delete issued through `tx`, so any `imported`/`overwritten`/
 * `renamed`/`deleted`/`skipped` increments recorded before the rejection are
 * phantom counts — they must be zeroed for every in-scope table.
 *
 * `failed` is *incremented* (not reset) so per-row validation failures recorded
 * before the transaction (see `applyBackup`) survive alongside the atomic
 * failure signal, matching the non-atomic `runMerge` catch (`failed++`).
 * `notes` is left untouched for the same reason — invalid-row notes describe
 * rows that failed validation independently of the rolled-back transaction.
 */
function markAtomicRollback(
  result: BackupImportResult,
  tables: BackupTableName[]
) {
  for (const table of tables) {
    const t = result.tables[table]!
    t.imported = 0
    t.skipped = 0
    t.overwritten = 0
    t.renamed = 0
    t.deleted = 0
    t.failed++
  }
}

/**
 * Every statement was staged and the client then stopped waiting for the
 * COMMIT: Postgres may still have committed, so this is not a rollback.
 */
function commitOutcomeUnknown(staged: boolean, err: unknown): boolean {
  return staged && err instanceof TransactionTimeoutError && err.clientSide
}

const COMMIT_OUTCOME_UNKNOWN =
  'Database operation failed: the commit timed out; outcome unknown: verify the data'

function pkWhere(desc: TableDescriptor, row: Row): Record<string, unknown> {
  if (desc.pk.length === 1) return { [desc.pk[0]]: row[desc.pk[0]] }
  const compound = desc.pk.join('_')
  return { [compound]: Object.fromEntries(desc.pk.map(f => [f, row[f]])) }
}

/** Loads DB-present PKs for this table's FK targets into `livePks`. */
async function prefetchFkTargets(
  db: DbClient,
  desc: TableDescriptor,
  rows: Row[],
  state: MergeState
) {
  for (const fk of desc.fks) {
    const set = (state.livePks[fk.target] ??= new Set<string>())
    const missing = new Set<unknown>()
    for (const row of rows) {
      const value = row[fk.field]
      if (value == null) continue
      if (!set.has(String(value))) missing.add(value)
    }
    if (missing.size === 0) continue
    const tdesc = TABLE_DESCRIPTORS[fk.target]
    const field = tdesc.pk[0]
    const found = (await db[tdesc.model].findMany({
      where: { [field]: { in: [...missing] } },
      select: { [field]: true }
    })) as Row[]
    for (const f of found) set.add(String(f[field]))
  }
}

/** Rewrites denormalized references (Card.username) to a renamed target. */
function applySoftRefs(desc: TableDescriptor, row: Row, state: MergeState) {
  for (const sr of desc.softRefs) {
    const value = row[sr.field]
    if (value == null) continue
    const entry = state.renames.find(
      e => e.old === value && e.userId === row.userId
    )
    if (entry) row[sr.field] = entry.next
  }
}

/**
 * Nulls nullable FKs whose target is absent; signals a skip when a required FK
 * target is absent. Assumes `prefetchFkTargets` has run for this table.
 */
function fkGuard(
  desc: TableDescriptor,
  row: Row,
  state: MergeState
): { skip: boolean } {
  for (const fk of desc.fks) {
    const value = row[fk.field]
    if (value == null) continue
    if (state.livePks[fk.target]?.has(String(value))) continue
    if (fk.required) return { skip: true }
    row[fk.field] = null
  }
  return { skip: false }
}

/**
 * Enforces the partial-unique invariants (one primary address / default wallet
 * per user, one pending token per card+kind) before writing a flagged row.
 * Mutates `row` (coercing a flag to false) or unsets the DB incumbent, per
 * `prefer`. Returns `{ skip: true }` for a predicate-based clash (pending token)
 * that should not be duplicated.
 */
async function reconcilePartialUniques(
  db: WriteClient,
  desc: TableDescriptor,
  row: Row,
  state: MergeState,
  prefer: boolean
): Promise<{ skip: boolean }> {
  for (const pu of desc.partialUniques) {
    if (pu.flag) {
      if (row[pu.flag] !== true) continue
      const scopeKey = `${desc.name}:${pu.flag}:${fieldsKey(pu.scope, row)}`
      if (state.claimedScopes.has(scopeKey)) {
        row[pu.flag] = false
        continue
      }
      const where = {
        AND: [{ [pu.flag]: true }, ...pu.scope.map(f => ({ [f]: row[f] }))]
      }
      const existing = (await db[desc.model].findMany({ where })) as Row[]
      const other = existing.find(e => pkKey(desc, e) !== pkKey(desc, row))
      if (other) {
        if (prefer) {
          await db[desc.model].update({
            where: pkWhere(desc, other),
            data: { [pu.flag]: false }
          })
        } else {
          row[pu.flag] = false
        }
      }
      state.claimedScopes.add(scopeKey)
    } else if (pu.where) {
      if (row[pu.where.field] !== pu.where.equals) continue
      const scopeKey = `${desc.name}:${pu.where.field}:${fieldsKey(pu.scope, row)}`
      if (state.claimedScopes.has(scopeKey)) return { skip: true }
      const where = {
        AND: [
          { [pu.where.field]: pu.where.equals },
          ...pu.scope.map(f => ({ [f]: row[f] }))
        ]
      }
      const existing = (await db[desc.model].findMany({ where })) as Row[]
      const other = existing.find(e => pkKey(desc, e) !== pkKey(desc, row))
      if (other) return { skip: true }
      state.claimedScopes.add(scopeKey)
    }
  }
  return { skip: false }
}

/**
 * Finds a free value for a renamed unique field by suffixing `-1`, `-2`, …
 * `taken` carries the names the archive itself brings: one of a later row is
 * not in the database yet, and that row would then clash with the copy.
 */
async function uniqueValue(
  db: WriteClient,
  desc: TableDescriptor,
  field: string,
  base: string,
  extraWhere: Record<string, unknown>,
  taken: Set<string>
): Promise<string> {
  for (let n = 1; n < 10_000; n++) {
    const candidate = `${base}-${n}`
    if (taken.has(candidate)) continue
    const clash = await db[desc.model].findFirst({
      where: { ...extraWhere, [field]: candidate },
      select: { [field]: true }
    })
    if (!clash) return candidate
  }
  // Extremely unlikely; fall back to a timestamp-free unique-ish suffix.
  return `${base}-${taken.size + 1}`
}

/**
 * Applies a full restore. `merge` resolves conflicts row-by-row; `replace`
 * wipes the backed-up tables first, then inserts verbatim. Runs in one
 * transaction when `atomic` (default), else best-effort per table.
 */
export async function applyBackup(
  parsed: ParsedBackup,
  resolution: BackupImportRequest
): Promise<BackupImportResult> {
  const tablesInScope = resolveTables(parsed.manifest.categories).filter(
    t => parsed.tables[t]
  )

  // 1. Schema-validate; invalid rows are recorded as failed and never written.
  const validByTable: Partial<Record<BackupTableName, Row[]>> = {}
  const result: BackupImportResult = {
    mode: resolution.mode,
    tables: {},
    hadErrors: false,
    errors: [],
    importedAt: new Date().toISOString()
  }
  for (const table of tablesInScope) {
    const tableResult = emptyTableResult()
    const schema = ROW_SCHEMAS[table]
    const valid: Row[] = []
    ;(parsed.tables[table] ?? []).forEach((raw, index) => {
      const res = schema.safeParse(raw)
      if (res.success) valid.push(res.data)
      else {
        tableResult.failed++
        tableResult.notes.push({ id: `row-${index}`, reason: 'invalid-row' })
      }
    })
    validByTable[table] = valid
    result.tables[table] = tableResult
  }

  // Portable backups carry plaintext NWC URIs inside the sensitive archive.
  // Re-encrypt every valid row before conflict classification or any DB write.
  for (const row of validByTable.remoteWallets ?? []) {
    if (row.type !== 'NWC') continue
    row.config = encryptRemoteWalletConfig(String(row.id), 'NWC', row.config)
    row.nwcConfigEncryptedAt = new Date()
  }

  // The proxy's two secrets travel as plaintext too; seal them the same way.
  for (const row of validByTable.proxyServiceConfig ?? []) {
    const id = String(row.id)
    if (row.nwcCiphertext)
      row.nwcCiphertext = encryptProxySecret(
        String(row.nwcCiphertext),
        id,
        'nwc'
      )
    if (row.receiptNsecCiphertext)
      row.receiptNsecCiphertext = encryptProxySecret(
        normalizeNostrPrivateKey(String(row.receiptNsecCiphertext)),
        id,
        'receipt-nsec'
      )
  }

  if (resolution.mode === 'replace') {
    await assertReplaceIsSafe(tablesInScope, validByTable, result)
  }

  const state: MergeState = {
    renames: [],
    livePks: {},
    claimedScopes: new Set(),
    newUsers: []
  }

  const perConflict = new Map(
    resolution.perConflict.map(p => [p.id, p.strategy])
  )
  const strategyFor = (
    conflictId: string,
    allowed: BackupResolutionStrategy[],
    suggested: BackupResolutionStrategy
  ): BackupResolutionStrategy => {
    const override = perConflict.get(conflictId)
    if (override && allowed.includes(override)) return override
    if (
      resolution.defaultStrategy &&
      allowed.includes(resolution.defaultStrategy)
    ) {
      return resolution.defaultStrategy
    }
    return suggested
  }

  try {
    if (resolution.mode === 'replace') {
      await runReplace(
        tablesInScope,
        validByTable,
        state,
        result,
        resolution.atomic
      )
    } else {
      await runMerge(
        tablesInScope,
        validByTable,
        state,
        result,
        resolution,
        strategyFor
      )
    }
  } finally {
    // A restore can rewrite the Settings table (incl. `root`, `endpoint`,
    // maintenance) — drop the hot snapshot even when it fails part-way.
    invalidateHotSettingsCache()
  }

  result.hadErrors =
    result.errors.length > 0 ||
    Object.values(result.tables).some(t => (t?.failed ?? 0) > 0)
  return result
}

// ── Replace mode ─────────────────────────────────────────────────────────────

const REFUSE_REPLACE = 'Replace refused, nothing was changed:'

/** Whether a replace of these tables can take sats in flight out of sight. */
const touchesProxyPayments = (tables: BackupTableName[]) =>
  tables.includes('proxyServiceConfig') || tables.includes('invoices')

/**
 * Sats a payer already sent sit in the wallet the live proxy configuration
 * names until they are forwarded, and an invoice being issued right now names
 * that wallet too. The settings route refuses to change it meanwhile; a restore
 * must not be the way around it. The answer only holds after `lockProxyConfig`,
 * in its transaction.
 */
async function assertNoProxyPaymentsInFlight(
  client: TransactionClient,
  tables: BackupTableName[]
) {
  if (!touchesProxyPayments(tables)) return
  const unsettled = tables.includes('invoices')
    ? // Deleting the invoices deletes their proxy payments, so one the payer
      // made and the wallet has not confirmed counts too. Intents first: an
      // intent turns into a payment, never the reverse.
      (await client.proxyInvoiceIntent.count({
        where: { expiresAt: { gt: new Date() } }
      })) +
      (await client.proxyPayment.count({
        where: { status: { notIn: ['COMPLETED', 'EXPIRED'] } }
      }))
    : await countOutstandingProxyPayments(client)
  if (unsettled > 0) {
    throw new ConflictError(
      `${REFUSE_REPLACE} ${unsettled} LUD-16 proxy payment(s) are not settled yet. Replacing invoices or the proxy configuration now would lose track of sats already received. Wait until they complete or expire.`
    )
  }
}

/**
 * Everything that can make a replace lose data is checked here, before the
 * first delete, and refuses the whole restore: replace is all or nothing.
 *
 * ponytail: the checks read the live database before the transaction opens, so
 * a row written in between is not seen. Restore with the instance in
 * maintenance mode. Only the proxy payments are counted again, under a lock.
 */
async function assertReplaceIsSafe(
  tables: BackupTableName[],
  validByTable: Partial<Record<BackupTableName, Row[]>>,
  result: BackupImportResult
) {
  const refuse = REFUSE_REPLACE

  // 1. A row the archive cannot give back must not cost the live row its place.
  const invalid = tables
    .filter(t => result.tables[t]!.failed > 0)
    .map(t => `${t} (${result.tables[t]!.failed})`)
  if (invalid.length > 0) {
    throw new ValidationError(
      `${refuse} the backup holds rows that are not valid: ${invalid.join(', ')}.`
    )
  }

  // 2. An archive without a single row would only delete.
  if (!tables.some(t => validByTable[t]?.length)) {
    throw new ValidationError(`${refuse} this backup contains no records.`)
  }

  // 3. Every required parent is in the archive, or in a table replace leaves
  //    alone. (An optional link to a missing row is cleared on insert.)
  const orphans: string[] = []
  for (const table of tables) {
    const rows = validByTable[table] ?? []
    for (const fk of TABLE_DESCRIPTORS[table].fks) {
      if (!fk.required) continue
      const target = TABLE_DESCRIPTORS[fk.target]
      const wanted = new Set(rows.map(r => r[fk.field]).filter(v => v != null))
      if (wanted.size === 0) continue
      const pk = target.pk[0]
      const present = new Set(
        (tables.includes(fk.target)
          ? (validByTable[fk.target] ?? [])
          : ((await (prisma as unknown as DbClient)[target.model].findMany({
              where: { [pk]: { in: [...wanted] } },
              select: { [pk]: true }
            })) as Row[])
        ).map(r => String(r[pk]))
      )
      const missing = [...wanted].filter(v => !present.has(String(v))).length
      if (missing > 0) orphans.push(`${table}.${fk.field} (${missing})`)
    }
  }
  if (orphans.length > 0) {
    throw new ValidationError(
      `${refuse} the backup holds rows whose parent is neither in it nor here: ${orphans.join(', ')}.`
    )
  }

  // 4. Money in flight.
  await assertNoProxyPaymentsInFlight(prisma, tables)

  // 5. Invoices this restore leaves alone would lose their owner and wallet.
  if (tables.includes('users') && !tables.includes('invoices')) {
    const owned = await prisma.invoice.count({
      where: {
        OR: [{ userId: { not: null } }, { remoteWalletId: { not: null } }]
      }
    })
    if (owned > 0) {
      throw new ConflictError(
        `${refuse} ${owned} invoice(s) here would lose their account and wallet, because this backup does not carry invoices. Use a backup that includes them, or restore in merge mode.`
      )
    }
  }

  // 6. Emptying a table also empties, by cascade, the tables that hang from it.
  //    Those must all come back from the archive.
  const replaced = new Set(tables.map(t => TABLE_DESCRIPTORS[t].model))
  const children = new Set(
    tables.flatMap(t => CASCADE_CHILDREN[t] ?? []).filter(m => !replaced.has(m))
  )
  const lost: { model: string; count: number }[] = []
  for (const model of children) {
    const count = await (
      prisma as unknown as Record<
        string,
        { count: (args?: unknown) => Promise<number> }
      >
    )[model].count(
      // Every account has a primary identity from its first sign-in, and the
      // restore writes it again for each user (see `addPrimaryIdentities`).
      model === 'nostrIdentity' ? { where: { isPrimary: false } } : undefined
    )
    if (count > 0) lost.push({ model, count })
  }
  if (lost.length > 0) {
    const names = lost.map(l => `${l.model} (${l.count})`).join(', ')
    const signInOnly = lost.every(l =>
      ['nostrIdentity', 'passkeyCredential'].includes(l.model)
    )
    throw new ConflictError(
      `${refuse} it would also delete data this backup does not carry: ${names}. ${
        signInOnly
          ? 'On a new instance, delete those passkeys and unlink those extra keys on the Account page, then replace again. Otherwise restore in merge mode instead.'
          : 'Restore in merge mode instead.'
      }`
    )
  }
}

async function runReplace(
  tables: BackupTableName[],
  validByTable: Partial<Record<BackupTableName, Row[]>>,
  state: MergeState,
  result: BackupImportResult,
  atomic: boolean
) {
  const apply = async (tx: TransactionClient) => {
    if (touchesProxyPayments(tables)) {
      await lockProxyConfig(tx)
      await assertNoProxyPaymentsInFlight(tx, tables)
    }
    const db = tx as unknown as WriteClient
    // The one column of a primary identity that the user sets and no backup
    // carries: keep it for the accounts that come back.
    const labels = new Map<unknown, unknown>()
    if (tables.includes('users')) {
      const primaries = (await db.nostrIdentity.findMany({
        where: { isPrimary: true, label: { not: null } },
        select: { pubkey: true, label: true }
      })) as Row[]
      for (const p of primaries) labels.set(p.pubkey, p.label)
    }
    // Delete children-first so cascades/RESTRICTs are satisfied.
    for (const table of [...BACKUP_TABLE_ORDER].reverse()) {
      if (!tables.includes(table)) continue
      const desc = TABLE_DESCRIPTORS[table]
      const { count } = (await db[desc.model].deleteMany({})) as {
        count: number
      }
      result.tables[table]!.deleted += count
    }
    // Insert parents-first; every row is "new" against the now-empty tables.
    for (const table of tables) {
      const desc = TABLE_DESCRIPTORS[table]
      const rows = validByTable[table] ?? []
      await prefetchFkTargets(db as DbClient, desc, rows, state)
      for (const row of rows) {
        const outcome = await insertNewRow(db, desc, row, state, false)
        applyOutcome(result, table, outcome)
      }
      await addPrimaryIdentities(db, state, labels)
    }
  }

  if (atomic) {
    let staged = false
    try {
      await safeTransaction(
        prisma,
        async tx => {
          await apply(tx)
          staged = true
        },
        { timeout: IMPORT_TX_TIMEOUT_MS, maxWait: IMPORT_TX_MAX_WAIT_MS }
      )
    } catch (err) {
      const wrapped = wrapTransactionError(err)
      if (commitOutcomeUnknown(staged, wrapped)) {
        result.errors.push({ message: COMMIT_OUTCOME_UNKNOWN })
      } else if (
        wrapped instanceof TransactionTimeoutError ||
        wrapped instanceof TransactionConnectionError
      ) {
        // The whole atomic transaction rolled back, so every staged mutation
        // was discarded by Postgres. Reset the phantom in-transaction counters
        // and flag every in-scope table as failed (see `markAtomicRollback`).
        markAtomicRollback(result, tables)
        result.errors.push({
          message: `Database operation failed: ${wrapped.message}`
        })
      } else {
        throw err
      }
    }
  } else {
    let staged = false
    try {
      await safeTransaction(
        prisma,
        async tx => {
          await apply(tx)
          staged = true
        },
        { timeout: IMPORT_TX_TIMEOUT_MS, maxWait: IMPORT_TX_MAX_WAIT_MS }
      )
    } catch (err) {
      if (err instanceof ConflictError) throw err
      const wrapped = wrapTransactionError(err)
      if (commitOutcomeUnknown(staged, wrapped)) {
        result.errors.push({ message: COMMIT_OUTCOME_UNKNOWN })
      } else {
        // Replace is one transaction either way: nothing above was kept.
        markAtomicRollback(result, tables)
        result.errors.push({
          message: wrapped instanceof Error ? wrapped.message : 'Replace failed'
        })
      }
    }
  }
}

// ── Merge mode ───────────────────────────────────────────────────────────────

async function runMerge(
  tables: BackupTableName[],
  validByTable: Partial<Record<BackupTableName, Row[]>>,
  state: MergeState,
  result: BackupImportResult,
  resolution: BackupImportRequest,
  strategyFor: (
    id: string,
    allowed: BackupResolutionStrategy[],
    suggested: BackupResolutionStrategy
  ) => BackupResolutionStrategy
) {
  /**
   * The live proxy configuration stays while payments depend on it. Runs before
   * anything else in the transaction that would write it.
   */
  const guardProxyConfig = async (tx: TransactionClient) => {
    const rows = validByTable.proxyServiceConfig ?? []
    if (rows.length === 0) return
    await lockProxyConfig(tx)
    if ((await countOutstandingProxyPayments(tx)) === 0) return
    const tableResult = result.tables.proxyServiceConfig!
    for (const row of rows) {
      tableResult.skipped++
      tableResult.notes.push({
        id: `proxyServiceConfig:${String(row.id)}`,
        reason: 'proxy-payments-unsettled'
      })
    }
    validByTable.proxyServiceConfig = []
  }

  const processTable = async (db: WriteClient, table: BackupTableName) => {
    const desc = TABLE_DESCRIPTORS[table]
    const rows = validByTable[table] ?? []
    await prefetchFkTargets(db as DbClient, desc, rows, state)
    const isParentAvailable = (target: BackupTableName, value: unknown) =>
      Boolean(state.livePks[target]?.has(String(value)))
    const ctx = await loadTableContext(db as DbClient, desc, rows)

    for (const row of rows) {
      const { status, conflict } = classifyRow(
        desc,
        row,
        ctx,
        isParentAvailable
      )

      if (status === 'identical') {
        markLive(state, desc, row)
        result.tables[table]!.skipped++
        continue
      }
      if (status === 'new') {
        const outcome = await insertNewRow(
          db,
          desc,
          row,
          state,
          resolution.preferBackupPrimary
        )
        applyOutcome(result, table, outcome)
        continue
      }

      // conflicting
      const c = conflict!
      const strategy = strategyFor(
        c.id,
        c.allowedStrategies,
        c.suggestedStrategy
      )

      if (
        c.kind === 'fk-target-missing' ||
        (c.kind !== 'partial-unique' && strategy === 'skip')
      ) {
        result.tables[table]!.skipped++
        if (c.kind === 'fk-target-missing') {
          result.tables[table]!.notes.push({
            id: c.id,
            reason: 'fk-target-missing'
          })
        } else if (table === 'users' && c.kind === 'secondary-unique') {
          result.tables[table]!.notes.push({
            id: c.id,
            reason: 'account-already-here'
          })
        } else if (table === 'proxyServiceConfig') {
          result.tables[table]!.notes.push({
            id: c.id,
            reason: 'proxy-config-kept'
          })
        }
        // A skipped PK-conflict keeps the existing (live) row; mark it available.
        if (c.kind === 'pk') markLive(state, desc, row)
        continue
      }

      if (c.kind === 'pk') {
        if (strategy === 'overwrite') {
          // Same rule as a fresh insert: never write a link to a missing row.
          if (fkGuard(desc, row, state).skip) {
            result.tables[table]!.skipped++
            result.tables[table]!.notes.push({
              id: c.id,
              reason: 'fk-target-missing'
            })
            markLive(state, desc, row)
            continue
          }
          await reconcilePartialUniques(
            db,
            desc,
            row,
            state,
            resolution.preferBackupPrimary
          )
          await db[desc.model].upsert({
            where: pkWhere(desc, row),
            update: toPrismaData(desc.name, row),
            create: toPrismaData(desc.name, row)
          })
          markLive(state, desc, row)
          result.tables[table]!.overwritten++
        } else if (
          strategy === 'rename' &&
          desc.renameChangesPk &&
          desc.renameField
        ) {
          await renamePkRow(db, desc, row, rows, state, result, table)
        } else {
          result.tables[table]!.skipped++
          markLive(state, desc, row)
        }
        continue
      }

      if (c.kind === 'secondary-unique') {
        if (
          strategy === 'rename' &&
          desc.renameField &&
          !desc.renameChangesPk
        ) {
          const base = String(row[desc.renameField])
          const next = await uniqueValue(
            db,
            desc,
            desc.renameField,
            base,
            { userId: row.userId },
            // Names are unique per account: another account's do not count.
            new Set(
              rows
                .filter(r => r.userId === row.userId)
                .map(r => String(r[desc.renameField!]))
            )
          )
          row[desc.renameField] = next
          const outcome = await insertNewRow(
            db,
            desc,
            row,
            state,
            resolution.preferBackupPrimary
          )
          if (outcome === 'imported') result.tables[table]!.renamed++
          else applyOutcome(result, table, outcome)
        } else {
          result.tables[table]!.skipped++
        }
        continue
      }

      if (c.kind === 'partial-unique') {
        // The row itself is new; import it, letting reconciliation settle the flag.
        const prefer =
          resolution.preferBackupPrimary || strategy === 'overwrite'
        const outcome = await insertNewRow(db, desc, row, state, prefer)
        applyOutcome(result, table, outcome)
        continue
      }
    }
    await addPrimaryIdentities(db, state)
  }

  if (resolution.atomic) {
    let staged = false
    try {
      await safeTransaction(
        prisma,
        async tx => {
          await guardProxyConfig(tx)
          for (const table of tables)
            await processTable(tx as unknown as WriteClient, table)
          staged = true
        },
        { timeout: IMPORT_TX_TIMEOUT_MS, maxWait: IMPORT_TX_MAX_WAIT_MS }
      )
    } catch (err) {
      const wrapped = wrapTransactionError(err)
      if (commitOutcomeUnknown(staged, wrapped)) {
        result.errors.push({ message: COMMIT_OUTCOME_UNKNOWN })
      } else if (
        wrapped instanceof TransactionTimeoutError ||
        wrapped instanceof TransactionConnectionError
      ) {
        // The whole atomic transaction rolled back, so every staged mutation
        // was discarded by Postgres. Reset the phantom in-transaction counters
        // and flag every in-scope table as failed (see `markAtomicRollback`).
        markAtomicRollback(result, tables)
        result.errors.push({
          message: `Database operation failed: ${wrapped.message}`
        })
      } else {
        throw err
      }
    }
  } else {
    for (const table of tables) {
      let staged = false
      try {
        await safeTransaction(
          prisma,
          async tx => {
            if (table === 'proxyServiceConfig') await guardProxyConfig(tx)
            await processTable(tx as unknown as WriteClient, table)
            staged = true
          },
          { timeout: IMPORT_TX_TIMEOUT_MS, maxWait: IMPORT_TX_MAX_WAIT_MS }
        )
      } catch (err) {
        const wrapped = wrapTransactionError(err)
        // Later tables look their parents up again instead of trusting rows
        // that may not be there.
        delete state.livePks[table]
        state.newUsers = []
        if (commitOutcomeUnknown(staged, wrapped)) {
          result.errors.push({ table, message: COMMIT_OUTCOME_UNKNOWN })
          continue
        }
        // This table's transaction rolled back: none of its rows were kept.
        markAtomicRollback(result, [table])
        result.errors.push({
          table,
          message: wrapped instanceof Error ? wrapped.message : 'Import failed'
        })
      }
    }
  }
}

// ── Row helpers ──────────────────────────────────────────────────────────────

type InsertOutcome = 'imported' | 'skipped'

/** Inserts a brand-new row with FK, soft-ref, and partial-unique handling. */
async function insertNewRow(
  db: WriteClient,
  desc: TableDescriptor,
  row: Row,
  state: MergeState,
  prefer: boolean
): Promise<InsertOutcome> {
  applySoftRefs(desc, row, state)
  if (fkGuard(desc, row, state).skip) return 'skipped'
  if ((await reconcilePartialUniques(db, desc, row, state, prefer)).skip)
    return 'skipped'
  await db[desc.model].create({ data: toPrismaData(desc.name, row) })
  markLive(state, desc, row)
  if (desc.name === 'users') state.newUsers.push(row)
  return 'imported'
}

/**
 * `NostrIdentity` is not in the archive, but its primary row only mirrors
 * `User.pubkey`. Written for every inserted user, as signing up does: without
 * it the account page lists no key, and none can be made primary.
 */
async function addPrimaryIdentities(
  db: WriteClient,
  state: MergeState,
  labels = new Map<unknown, unknown>()
) {
  const users = state.newUsers.splice(0)
  if (users.length === 0) return
  await db.nostrIdentity.createMany({
    data: users.map(user => ({
      pubkey: user.pubkey,
      userId: user.id,
      isPrimary: true,
      label: labels.get(user.pubkey) ?? null,
      createdAt: user.createdAt
    })),
    // In a merge the key may already be linked to an account here: it stays.
    skipDuplicates: true
  })
}

/** Creates a renamed copy of a PK-conflicting row (LightningAddress.username). */
async function renamePkRow(
  db: WriteClient,
  desc: TableDescriptor,
  row: Row,
  rows: Row[],
  state: MergeState,
  result: BackupImportResult,
  table: BackupTableName
) {
  const field = desc.renameField!
  const base = String(row[field])
  const next = await uniqueValue(
    db,
    desc,
    field,
    base,
    {},
    new Set([
      ...state.renames.map(r => r.next),
      ...rows.map(r => String(r[field]))
    ])
  )
  state.renames.push({ old: base, userId: row.userId, next })
  const renamed: Row = { ...row, [field]: next }
  applySoftRefs(desc, renamed, state)
  if (fkGuard(desc, renamed, state).skip) {
    result.tables[table]!.skipped++
    return
  }
  await reconcilePartialUniques(db, desc, renamed, state, false)
  await db[desc.model].create({ data: toPrismaData(desc.name, renamed) })
  markLive(state, desc, renamed)
  result.tables[table]!.renamed++
}

function markLive(state: MergeState, desc: TableDescriptor, row: Row) {
  ;(state.livePks[desc.name] ??= new Set<string>()).add(pkKey(desc, row))
}

function applyOutcome(
  result: BackupImportResult,
  table: BackupTableName,
  outcome: InsertOutcome
) {
  if (outcome === 'imported') result.tables[table]!.imported++
  else result.tables[table]!.skipped++
}
