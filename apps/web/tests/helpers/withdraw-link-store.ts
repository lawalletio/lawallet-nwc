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
 * claim gate statement with its `WithdrawLinkAttempt` hash ledger (a reused
 * hash is a unique violation that leaves the row untouched).
 */
export function withdrawLinkStore(overrides: Record<string, unknown> = {}) {
  const store = {
    row: createWithdrawLinkFixture(overrides) as unknown as WithdrawLink,
    attemptedHashes: new Set<string>()
  }
  // The claim gate is one raw statement: the guarded update and the ledger
  // insert, which commit or fail together.
  const answerOtherwise = vi
    .mocked(prismaMock.$queryRaw)
    .getMockImplementation()
  vi.mocked(prismaMock.$queryRaw).mockImplementation(((
    sql: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (!sql.join('?').includes('INSERT INTO "WithdrawLinkAttempt"')) {
      return answerOtherwise?.(sql, ...values)
    }
    // Each bound value follows the column it is written to or compared with.
    const bound: Record<string, unknown> = {}
    values.forEach((value, i) => {
      const column = /"(\w+)"\s*[=>]\s*$/.exec(sql[i])?.[1]
      if (column) bound[column] = value
    })
    const { id, expiresAt: now, ...data } = bound
    const row = store.row
    if (
      row.id !== id ||
      row.status !== 'ACTIVE' ||
      row.revokedAt ||
      row.expiresAt <= (now as Date)
    ) {
      return Promise.resolve([])
    }
    if (store.attemptedHashes.has(data.paymentHash as string)) {
      return Promise.reject(
        Object.assign(new Error('Raw query failed. Code: `23505`.'), {
          code: 'P2010',
          meta: { driverAdapterError: { cause: { originalCode: '23505' } } }
        })
      )
    }
    store.attemptedHashes.add(data.paymentHash as string)
    store.row = {
      ...row,
      ...data,
      status: 'PENDING',
      attempt: row.attempt + 1,
      lastError: null
    } as WithdrawLink
    return Promise.resolve([{ attempt: store.row.attempt }])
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
