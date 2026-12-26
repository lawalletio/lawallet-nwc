import { vi } from 'vitest'

interface Row extends Record<string, unknown> {
  id: string
}
type Args = { where: Record<string, unknown>; data: Record<string, unknown> }

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    if (key === 'OR') {
      return (wanted as Record<string, unknown>[]).some(any =>
        matches(row, any)
      )
    }
    // A filter through a relation: a test seeds only the rows it means.
    if (!(key in row)) return true
    const value = row[key]
    if (typeof wanted !== 'object' || wanted === null) return value === wanted
    if (wanted instanceof Date) return Number(value) === Number(wanted)
    const filter = wanted as {
      in?: unknown[]
      notIn?: unknown[]
      not?: unknown
      gt?: bigint
      hasSome?: unknown[]
      isEmpty?: boolean
    }
    if (filter.in) return filter.in.includes(value)
    if (filter.notIn) return !filter.notIn.includes(value)
    if ('not' in filter) return value !== filter.not
    if (filter.gt !== undefined) return (value as bigint) > filter.gt
    if (filter.hasSome) {
      return filter.hasSome.some(id => (value as unknown[]).includes(id))
    }
    if (filter.isEmpty) return (value as unknown[]).length === 0
    return value === wanted
  })
}

/**
 * Backs the mocked delegate of an attempt or leg table with rows in memory, so that a
 * test can assert what is stored in the end instead of the writes that led to
 * it. Returns the live rows.
 */
export function attemptTable<R extends Row>(delegate: object, rows: R[]): R[] {
  const stored = rows.map(row => ({ ...row }))
  const find = async ({ where }: Args) => {
    const row = stored.find(candidate => matches(candidate, where))
    return row ? { ...row } : null
  }
  const mocks: Record<string, (args: Args) => Promise<unknown>> = {
    findUnique: find,
    findUniqueOrThrow: find,
    findFirst: find,
    findMany: async ({ where }) =>
      stored.filter(row => matches(row, where)).map(row => ({ ...row })),
    updateMany: async ({ where, data }) => {
      const changed = stored.filter(row => matches(row, where))
      for (const row of changed) Object.assign(row, data)
      return { count: changed.length }
    },
    create: async ({ data }) => {
      const row = {
        id: `attempt-${stored.length + 1}`,
        status: 'PENDING',
        preimage: null,
        routingFeeMsats: null,
        errorCode: null,
        errorMessage: null,
        unpaidProof: null,
        inDoubt: false,
        walletRecordAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        resolvedAt: null,
        ...data
      } as unknown as R
      stored.push(row)
      return { ...row }
    }
  }
  for (const [method, implementation] of Object.entries(mocks)) {
    vi.mocked(
      (delegate as Record<string, (args: Args) => Promise<unknown>>)[method]
    ).mockImplementation(implementation)
  }
  return stored
}
