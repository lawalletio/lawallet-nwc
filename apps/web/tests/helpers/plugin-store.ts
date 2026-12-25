import { vi } from 'vitest'
import { prismaMock } from '@/tests/helpers/prisma-mock'
import { invalidateHotSettingsCache } from '@/lib/settings'

interface RecordRow {
  pluginId: string
  kind: string
  key: string
  data: unknown
  createdAt: Date
}

type RecordFilter = Partial<Pick<RecordRow, 'pluginId' | 'kind' | 'key'>>

const matches = (row: RecordRow, where: RecordFilter = {}) =>
  (where.pluginId === undefined || row.pluginId === where.pluginId) &&
  (where.kind === undefined || row.kind === where.kind) &&
  (where.key === undefined || row.key === where.key)

/**
 * In-memory `Settings` and `PluginRecord` tables behind prismaMock, so a test
 * reads what the plugin system left stored (`settings`, `records()`) instead
 * of the arguments of a Prisma call. Call it in `beforeEach`, after
 * `resetPrismaMock()`.
 */
export function pluginStore() {
  const settings = new Map<string, string>()
  let rows: RecordRow[] = []
  let clock = 0

  vi.mocked(prismaMock.settings.findMany).mockImplementation((async (args?: {
    where?: { name?: { in: string[] } }
  }) => {
    const names = args?.where?.name?.in
    return [...settings]
      .filter(([name]) => !names || names.includes(name))
      .map(([name, value]) => ({ name, value }))
  }) as never)
  vi.mocked(prismaMock.settings.upsert).mockImplementation((async ({
    where,
    update,
    create
  }: {
    where: { name: string }
    update: { value: string }
    create: { value: string }
  }) => {
    const { value } = settings.has(where.name) ? update : create
    settings.set(where.name, value)
    return { name: where.name, value }
  }) as never)

  vi.mocked(prismaMock.pluginRecord.upsert).mockImplementation((async ({
    where,
    update,
    create
  }: {
    where: { pluginId_kind_key: Required<RecordFilter> }
    update: { data: unknown }
    create: Omit<RecordRow, 'createdAt'>
  }) => {
    const existing = rows.find(row => matches(row, where.pluginId_kind_key))
    if (existing) {
      existing.data = update.data
      return existing
    }
    const row = { ...create, createdAt: new Date(++clock) }
    rows.push(row)
    return row
  }) as never)
  vi.mocked(prismaMock.pluginRecord.findUnique).mockImplementation(
    (async ({
      where
    }: {
      where: { pluginId_kind_key: Required<RecordFilter> }
    }) =>
      rows.find(row => matches(row, where.pluginId_kind_key)) ?? null) as never
  )
  vi.mocked(prismaMock.pluginRecord.findMany).mockImplementation(
    (async (args?: {
      where?: RecordFilter
      orderBy?: { createdAt?: 'asc' | 'desc' }
    }) => {
      const sign = { asc: 1, desc: -1, none: 0 }[
        args?.orderBy?.createdAt ?? 'none'
      ]
      return rows
        .filter(row => matches(row, args?.where))
        .sort((a, b) => sign * (a.createdAt.getTime() - b.createdAt.getTime()))
    }) as never
  )
  vi.mocked(prismaMock.pluginRecord.deleteMany).mockImplementation(
    (async (args?: { where?: RecordFilter }) => {
      const before = rows.length
      rows = rows.filter(row => !matches(row, args?.where))
      return { count: before - rows.length }
    }) as never
  )

  invalidateHotSettingsCache()

  return {
    /** The Settings table, `name → value`. */
    settings,
    /** Stored records, optionally narrowed to one plugin / kind / key. */
    records: (where?: RecordFilter) => rows.filter(row => matches(row, where)),
    /** Put a row in the table without going through the code under test. */
    seed(pluginId: string, kind: string, key: string, data: unknown) {
      rows.push({ pluginId, kind, key, data, createdAt: new Date(++clock) })
    },
    /** What an admin toggle leaves behind, visible to the next read. */
    setEnabled(pluginId: string, enabled: boolean) {
      settings.set(`plugin.${pluginId}.enabled`, String(enabled))
      invalidateHotSettingsCache()
    }
  }
}
