type AccountRow = { id: string; pubkey: string; role: string }
type FindUnique = (args: never) => unknown

/**
 * `resolveAccountByPubkey` is one raw statement (`lib/auth/account.ts`). This
 * answers it from the per-model stubs a test already sets up, the linked
 * identity first and `User.pubkey` as the fallback, so a test keeps describing
 * an account as rows instead of as SQL. Every other raw query answers
 * `undefined`, as a bare `vi.fn()` does.
 *
 * What the real statement does is checked against Postgres in
 * `tests/database/account-lookup.postgres.test.ts`.
 */
export function accountLookupFrom(db: {
  nostrIdentity: { findUnique: FindUnique }
  user: { findUnique: FindUnique }
}) {
  return async (query: unknown, ...values: unknown[]): Promise<unknown> => {
    const sql = Array.isArray(query) ? query.join('?') : ''
    if (!sql.includes('FROM "NostrIdentity" i')) return undefined

    const pubkey = values[0]
    const select = { id: true, pubkey: true, role: true }
    const identity = (await db.nostrIdentity.findUnique({
      where: { pubkey },
      select: { user: { select } }
    } as never)) as { user?: AccountRow } | null | undefined
    const user =
      identity?.user ??
      ((await db.user.findUnique({
        where: { pubkey },
        select
      } as never)) as AccountRow | null | undefined)
    return user ? [{ id: user.id, pubkey: user.pubkey, role: user.role }] : []
  }
}
