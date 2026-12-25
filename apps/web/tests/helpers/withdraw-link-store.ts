import { vi } from 'vitest'
import type { WithdrawLink } from '@/lib/generated/prisma'
import { prismaMock } from '@/tests/helpers/prisma-mock'
import { createWithdrawLinkFixture } from '@/tests/helpers/fixtures'

type Where = Record<string, unknown>

function matches(row: WithdrawLink, where: Where, hasPaid = false): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') {
      return (cond as Where[]).some(w => matches(row, w, hasPaid))
    }
    // The one relation filter in use: `attempts: { none: { preimage: … } }`,
    // "no claim of this link is known to have been paid".
    if (key === 'attempts') return !hasPaid
    const value = (row as unknown as Record<string, unknown>)[key]
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const op = cond as { gt?: Date; lte?: Date; in?: unknown[] }
      if (op.in) return op.in.includes(value)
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
 * `withdrawLinkAttempt` hash ledger (primary key → P2002, and the proof a
 * late settlement records on it) and transaction rollback.
 */
export function withdrawLinkStore(overrides: Record<string, unknown> = {}) {
  const store = {
    row: createWithdrawLinkFixture(overrides) as unknown as WithdrawLink,
    attemptedHashes: new Set<string>(),
    /** Ledger rows that carry a preimage, by payment hash. */
    paidAttempts: new Map<string, { preimage: string; paidAt: Date }>(),
    /** Hashes whose claim the wallet refused before it sent anything. */
    notSent: new Set<string>()
  }
  const hasPaid = () => store.paidAttempts.size > 0
  vi.mocked(prismaMock.withdrawLinkAttempt.updateMany).mockImplementation(
    (async ({
      where,
      data
    }: {
      where: { paymentHash: string }
      data: { preimage: string; paidAt: Date } | { notSent: true }
    }) => {
      if ('notSent' in data) {
        store.notSent.add(where.paymentHash)
        return { count: 1 }
      }
      if (
        !store.attemptedHashes.has(where.paymentHash) ||
        store.paidAttempts.has(where.paymentHash)
      ) {
        return { count: 0 }
      }
      store.paidAttempts.set(where.paymentHash, data)
      return { count: 1 }
    }) as never
  )
  vi.mocked(prismaMock.withdrawLinkAttempt.findFirst).mockImplementation(
    (async () => {
      const [paid] = store.paidAttempts
      return paid
        ? {
            paymentHash: paid[0],
            ...paid[1],
            link: { amountSats: store.row.amountSats }
          }
        : null
    }) as never
  )
  vi.mocked(prismaMock.$transaction).mockImplementation((async (
    fn: unknown
  ) => {
    if (typeof fn !== 'function') return Promise.all(fn as Promise<unknown>[])
    const row = store.row
    const hashes = new Set(store.attemptedHashes)
    const paid = new Map(store.paidAttempts)
    try {
      return await fn(prismaMock)
    } catch (err) {
      store.row = row
      store.attemptedHashes = hashes
      store.paidAttempts = paid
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
  for (const find of [
    prismaMock.withdrawLink.findUnique,
    prismaMock.withdrawLink.findUniqueOrThrow
  ]) {
    vi.mocked(find as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where: Where }) =>
        matches(store.row, where, hasPaid()) ? { ...store.row } : null
    )
  }
  vi.mocked(prismaMock.withdrawLink.updateMany).mockImplementation((async ({
    where,
    data
  }: {
    where: Where
    data: Record<string, unknown>
  }) => {
    if (!matches(store.row, where, hasPaid())) return { count: 0 }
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
