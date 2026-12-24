import { vi } from 'vitest'

interface Row extends Record<string, unknown> {
  id: string
}
type Args = { where: Record<string, unknown>; data: Record<string, unknown> }

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    // A filter through a relation: a test seeds only the rows it means.
    if (!(key in row)) return true
    const filter = wanted as { in?: unknown[]; notIn?: unknown[] }
    if (filter?.in) return filter.in.includes(row[key])
    if (filter?.notIn) return !filter.notIn.includes(row[key])
    return row[key] === wanted
  })
}

/**
 * Backs the mocked delegate of an attempt table with rows in memory, so that a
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
