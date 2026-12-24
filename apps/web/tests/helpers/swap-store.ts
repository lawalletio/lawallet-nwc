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

/**
 * An in-memory `swap` table behind prismaMock. `findFirst` honours the id and
 * the owner, `update` writes through, so a test reads the row a request left
 * behind (`get`) instead of the arguments of a Prisma call.
 */
export function swapStore(...rows: Swap[]) {
  const table = new Map(rows.map(row => [row.id, row]))
  vi.mocked(prismaMock.swap.findFirst).mockImplementation((async ({
    where
  }: {
    where: { id: string; userId?: string }
  }) => {
    const row = table.get(where.id)
    if (!row || (where.userId && row.userId !== where.userId)) return null
    return { ...row }
  }) as never)
  vi.mocked(prismaMock.swap.update).mockImplementation((async ({
    where,
    data
  }: {
    where: { id: string }
    data: Partial<Swap>
  }) => {
    const next = { ...table.get(where.id)!, ...data, updatedAt: new Date() }
    table.set(where.id, next)
    return { ...next }
  }) as never)
  return {
    get: (id = 's1') => table.get(id)!,
    writes: () =>
      vi
        .mocked(prismaMock.swap.update)
        .mock.calls.map(([args]) => (args as { data: Partial<Swap> }).data)
  }
}
