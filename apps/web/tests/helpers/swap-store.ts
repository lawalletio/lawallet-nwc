import { vi } from 'vitest'
import type { Swap } from '@/lib/generated/prisma'
import { prismaMock } from '@/tests/helpers/prisma-mock'

/** A pending, unpaid Lightning cash-out owned by `user-1`. */
export function swapRow(overrides: Record<string, unknown> = {}): Swap {
  return {
    id: 's1',
    userId: 'user-1',
    provider: 'wapu',
    externalId: 'dep-1',
    destination: 'mi.alias.mp',
    holderName: 'Ana',
    amountArs: 20_000,
    amountSats: 10_100,
    amountUsdt: null,
    network: 'lightning',
    bolt11: null,
    payinAddress: null,
    bip21: null,
    payinWatch: null,
    status: 'PENDING',
    providerStatus: 'Awaiting transfer',
    receiptUrl: null,
    expiresAt: new Date(Date.now() + 3600_000),
    paidAt: null,
    createdAt: new Date(Date.now() - 120_000),
    updatedAt: new Date(Date.now() - 60_000),
    ...overrides
  } as unknown as Swap
}

type Where = Record<string, unknown>

/** Equality and `in`, the only conditions a swap write uses. */
const matches = (row: Swap, where: Where) =>
  Object.entries(where).every(([key, wanted]) => {
    const value = row[key as keyof Swap] ?? null
    return wanted && typeof wanted === 'object' && 'in' in wanted
      ? (wanted.in as unknown[]).includes(value)
      : value === wanted
  })

/**
 * An in-memory `swap` table behind prismaMock. Reads honour the id and the
 * owner, a write lands only on the rows its condition matches, so a test reads
 * the row a request left behind (`get`) instead of the arguments of a Prisma
 * call. What a mock cannot show, two requests racing for one row, is in
 * tests/database/swaps.postgres.test.ts.
 */
export function swapStore(...rows: Swap[]) {
  const table = new Map(rows.map(row => [row.id, row]))
  const writes: Partial<Swap>[] = []
  const find = async ({ where }: { where: Where }) => {
    const row = [...table.values()].find(row => matches(row, where))
    return row ? { ...row } : null
  }
  const write = async ({
    where,
    data
  }: {
    where: Where
    data: Partial<Swap>
  }) => {
    const set = Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined)
    )
    return [...table.values()]
      .filter(row => matches(row, where))
      .map(row => {
        const next = { ...row, ...set, updatedAt: new Date() } as Swap
        table.set(row.id, next)
        writes.push(set)
        return { ...next }
      })
  }
  vi.mocked(prismaMock.swap.findFirst).mockImplementation(find as never)
  vi.mocked(prismaMock.swap.findUniqueOrThrow).mockImplementation(find as never)
  // The locked write. A test that makes it fail (a duplicate key) stubs one call.
  vi.mocked(prismaMock.swap.update).mockImplementation(
    (async (args: Parameters<typeof write>[0]) =>
      (await write(args))[0]) as never
  )
  // Taking the row lock.
  vi.mocked(prismaMock.$queryRaw).mockResolvedValue([])
  vi.mocked(prismaMock.swap.updateMany).mockImplementation((async (
    args: Parameters<typeof write>[0]
  ) => ({ count: (await write(args)).length })) as never)
  return {
    get: (id = 's1') => table.get(id)!,
    /** The data of every write that changed a row. */
    writes: () => writes
  }
}
