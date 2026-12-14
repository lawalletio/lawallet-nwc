import { vi } from 'vitest'
import type { WithdrawLink } from '@/lib/generated/prisma'
import { prismaMock } from '@/tests/helpers/prisma-mock'
import { createWithdrawLinkFixture } from '@/tests/helpers/fixtures'

type Where = Record<string, unknown>

function matches(row: WithdrawLink, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Where[]).some(w => matches(row, w))
    const value = (row as unknown as Record<string, unknown>)[key]
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const op = cond as { gt?: Date; lte?: Date }
      if (op.gt) return value instanceof Date && value > op.gt
      if (op.lte) return value instanceof Date && value <= op.lte
    }
    if (cond instanceof Date) {
      return value instanceof Date && value.getTime() === cond.getTime()
    }
    return value === cond
  })
}

/**
 * A one-row in-memory `withdrawLink` table behind prismaMock, honouring the
 * guarded `updateMany` predicates the claim state machine relies on, plus the
 * `withdrawLinkAttempt` hash ledger (primary key → P2002) and transaction
 * rollback.
 */
export function withdrawLinkStore(overrides: Record<string, unknown> = {}) {
  const store = {
    row: createWithdrawLinkFixture(overrides) as unknown as WithdrawLink,
    attemptedHashes: new Set<string>()
  }
  vi.mocked(prismaMock.$transaction).mockImplementation((async (
    fn: unknown
  ) => {
    if (typeof fn !== 'function') return Promise.all(fn as Promise<unknown>[])
    const row = store.row
    const hashes = new Set(store.attemptedHashes)
    try {
      return await fn(prismaMock)
    } catch (err) {
      store.row = row
      store.attemptedHashes = hashes
      throw err
    }
  }) as never)
  vi.mocked(prismaMock.withdrawLinkAttempt.create).mockImplementation((async ({
    data
  }: {
    data: { paymentHash: string }
  }) => {
    if (store.attemptedHashes.has(data.paymentHash)) {
      throw Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002'
      })
    }
    store.attemptedHashes.add(data.paymentHash)
    return data
  }) as never)
  vi.mocked(prismaMock.withdrawLink.findUnique).mockImplementation((async ({
    where
  }: {
    where: Where
  }) => (matches(store.row, where) ? { ...store.row } : null)) as never)
  vi.mocked(prismaMock.withdrawLink.updateMany).mockImplementation((async ({
    where,
    data
  }: {
    where: Where
    data: Record<string, unknown>
  }) => {
    if (!matches(store.row, where)) return { count: 0 }
    const next = { ...store.row } as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(data)) {
      const inc = (value as { increment?: number } | null)?.increment
      next[key] = inc !== undefined ? (next[key] as number) + inc : value
    }
    store.row = next as unknown as WithdrawLink
    return { count: 1 }
  }) as never)
  return store
}
