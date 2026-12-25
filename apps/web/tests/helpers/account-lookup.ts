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

type FindFirst = (args: never) => unknown

/**
 * `loadMe` (`app/api/users/me/load-me.ts`) is one raw statement too. This
 * answers it from the stubs its Prisma reads used: `user.findUnique` with the
 * primary address and its wallet nested, and `accountRecovery.findFirst` for
 * the open transfer notice. Checked against Postgres in
 * `tests/database/users-me.postgres.test.ts`.
 */
export function meFrom(db: {
  user: { findUnique: FindUnique }
  accountRecovery: { findFirst: FindFirst }
}) {
  return async (query: unknown, ...values: unknown[]): Promise<unknown> => {
    const sql = Array.isArray(query) ? query.join('?') : ''
    if (!sql.includes('"noticeSummary"')) return undefined

    const id = values[0]
    const user = (await db.user.findUnique({
      where: { id },
      include: {
        lightningAddresses: {
          where: { isPrimary: true },
          take: 1,
          include: { remoteWallet: true }
        }
      }
    } as never)) as Record<string, any> | null | undefined
    if (!user) return []
    const address = user.lightningAddresses?.[0]
    const wallet = address?.remoteWallet
    const notice = (await db.accountRecovery.findFirst({
      where: { fromUserId: user.id, noticeDismissedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true, summary: true }
    } as never)) as Record<string, any> | null | undefined

    return [
      {
        id: user.id,
        currencyPrefs: user.currencyPrefs,
        cardRecoveryEnabled: user.cardRecoveryEnabled,
        cardBalanceShared: user.cardBalanceShared,
        username: address?.username ?? null,
        mode: address?.mode ?? null,
        redirect: address?.redirect ?? null,
        remoteWalletId: address?.remoteWalletId ?? null,
        walletId: wallet?.id ?? null,
        walletType: wallet?.type ?? null,
        walletStatus: wallet?.status ?? null,
        walletConfig: wallet?.config ?? null,
        walletCustody: wallet?.custody ?? null,
        walletUpdatedAt: wallet?.updatedAt ?? null,
        noticeId: notice?.id ?? null,
        noticeCreatedAt: notice?.createdAt ?? null,
        noticeSummary: notice?.summary ?? null
      }
    ]
  }
}

/**
 * `loadLud16Address` (`app/api/lud16/[username]/load-address.ts`), answered
 * from the `lightningAddress.findUnique` stub its Prisma read used, with the
 * bound wallet and the owner nested. Checked against Postgres in
 * `tests/database/lud16-address.postgres.test.ts`.
 */
export function lud16AddressFrom(db: {
  lightningAddress: { findUnique: FindUnique }
}) {
  return async (query: unknown, ...values: unknown[]): Promise<unknown> => {
    const sql = Array.isArray(query) ? query.join('?') : ''
    if (!sql.includes('FROM "LightningAddress" AS la')) return undefined

    const username = values[0]
    const address = (await db.lightningAddress.findUnique({
      where: { username },
      include: {
        remoteWallet: {
          select: { id: true, type: true, config: true, status: true }
        },
        user: { select: { id: true, pubkey: true, allowVouchers: true } }
      }
    } as never)) as Record<string, any> | null | undefined
    if (!address) return []
    const wallet = address.remoteWallet

    return [
      {
        username: address.username ?? username,
        mode: address.mode,
        redirect: address.redirect ?? null,
        isPrimary: address.isPrimary,
        usdtPolygonAddress: address.usdtPolygonAddress ?? null,
        userId: address.user?.id ?? address.userId,
        pubkey: address.user?.pubkey,
        allowVouchers: address.user?.allowVouchers,
        walletId: wallet?.id ?? null,
        walletType: wallet?.type ?? null,
        walletConfig: wallet?.config ?? null,
        walletStatus: wallet?.status ?? null
      }
    ]
  }
}
