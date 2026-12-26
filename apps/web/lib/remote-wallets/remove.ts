import type { Prisma, RemoteWallet } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { eventBus } from '@/lib/events/event-bus'
import { logger } from '@/lib/logger'
import { MCP_CALL_HEADER } from '@/lib/mcp/types'
import { prisma } from '@/lib/prisma'
import {
  holdsProtectedBalance,
  readWalletBalance
} from '@/lib/wallet/last-balance'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import {
  clearPrimaryWalletLinkToWallet,
  getPrimaryRemoteWalletIdForUser
} from '@/lib/wallet/primary-wallet'
import { ConflictError } from '@/types/server/errors'

/**
 * The balance the owner saw and accepted to leave behind: the exact sats, or
 * `unknown`. A header on purpose: MCP tools neither offer nor forward one, so
 * an agent can only remove an empty wallet.
 */
export const CONFIRM_BALANCE_HEADER = 'x-confirm-balance'

/**
 * How many payments with no final result the owner accepts to leave that way.
 * Asked for apart from the balance, and never taken from an MCP call.
 */
export const CONFIRM_UNRESOLVED_HEADER = 'x-confirm-unresolved'

/** From this age on, the owner may stop waiting for a payment's result. */
const UNRESOLVED_AFTER_MS = 30 * 24 * 60 * 60 * 1000

/** How long a removal waits for the wallet to say what it holds. */
const BALANCE_WAIT_MS = 5000

/**
 * Refuses while a payment out of the wallet has no final result, since only
 * this wallet can say how it ended, and while an automatic forward is not
 * finished, since only this wallet can pay what it still owes. A finished
 * receipt can keep a leftover of the routing reserve for the next forward;
 * that does not count.
 *
 * Some never get a result: the wallet is gone, or no longer knows. Once all of
 * them are over 30 days old the owner can confirm how many there are and remove
 * the wallet. That changes nothing about them: they are not released, refunded
 * or sent again.
 *
 * @param options.unchecked How many the wallet could not be asked about just
 *   now. While there are any, the count is not taken as confirmed.
 * @throws {ConflictError} `details.unresolved` is the count to confirm. Without
 *   it the refusal cannot be confirmed.
 */
export async function assertNoOpenPayments(
  walletId: string,
  request: Request,
  {
    client = prisma,
    unchecked = 0
  }: { client?: Prisma.TransactionClient; unchecked?: number } = {}
): Promise<void> {
  const cutoff = new Date(Date.now() - UNRESOLVED_AFTER_MS)
  const status = { in: ['PENDING' as const, 'UNKNOWN' as const] }
  const recent = { createdAt: { gte: cutoff } }
  const old = { createdAt: { lt: cutoff } }
  const unfinished = { notIn: ['COMPLETED' as const, 'RETAINED' as const] }
  const select = { id: true }
  const open =
    ((await client.cardPaymentAttempt.findFirst({
      where: { walletId, status, ...recent },
      select
    })) &&
      'A card payment') ||
    ((await client.remoteWalletForwardAttempt.findFirst({
      where: { status, leg: { receipt: { walletId } }, ...recent },
      select
    })) &&
      'An automatic forward') ||
    ((await client.withdrawLink.findFirst({
      where: {
        walletId,
        status: 'PENDING',
        // The link can be much older than its payment.
        OR: [{ claimedAt: null }, { claimedAt: { gte: cutoff } }]
      },
      select
    })) &&
      'A withdraw link payment') ||
    ((await client.mcpPayment.findFirst({
      where: { walletId, status, ...recent },
      select
    })) &&
      'A payment sent by a connected assistant')
  if (open) {
    throw new ConflictError(
      `${open} from this wallet has no final result yet, and only this wallet can tell how it ended. Try again once it is resolved.`,
      { reason: 'OPEN_PAYMENT' }
    )
  }
  if (
    await client.remoteWalletForwardReceipt.findFirst({
      where: { walletId, status: unfinished, ...recent },
      select
    })
  ) {
    throw new ConflictError(
      'This wallet still has to forward money it received. Let its automatic forwards finish, resuming them if they are paused, and try again.',
      { reason: 'UNFINISHED_FORWARD' }
    )
  }

  // A card has one open payment at most, so this is also how many cards wait.
  const cards = await client.cardPaymentAttempt.count({
    where: { walletId, status, ...old }
  })
  const unresolved =
    cards +
    (await client.withdrawLink.count({
      where: { walletId, status: 'PENDING', claimedAt: { lt: cutoff } }
    })) +
    (await client.mcpPayment.count({
      where: { walletId, status, ...old }
    })) +
    // By receipt, so a forward counts once however many attempts it took.
    (await client.remoteWalletForwardReceipt.count({
      where: {
        walletId,
        ...old,
        OR: [
          { status: unfinished },
          { legs: { some: { attempts: { some: { status } } } } }
        ]
      }
    }))
  if (unresolved === 0) return
  if (unchecked > 0) {
    throw new ConflictError(
      `${unchecked === 1 ? '1 payment' : `${unchecked} payments`} from this wallet could not be checked with it just now. Try again in a moment.`,
      { reason: 'UNCHECKED_PAYMENTS', unchecked }
    )
  }
  if (
    !request.headers.has(MCP_CALL_HEADER) &&
    request.headers.get(CONFIRM_UNRESOLVED_HEADER) === String(unresolved)
  ) {
    return
  }
  // Money the wallet received and never sent on: a leg that was not tried or
  // whose last try is proven not paid. Another leg may still be in doubt.
  const unsent = {
    walletId,
    ...old,
    status: unfinished,
    OR: [
      { legs: { none: {} } },
      {
        legs: {
          some: {
            status: {
              in: ['READY' as const, 'REJECTED' as const, 'EXPIRED' as const]
            }
          }
        }
      }
    ]
  }
  const notForwarded = await client.remoteWalletForwardReceipt.count({
    where: unsent
  })
  const onlyUnsent = await client.remoteWalletForwardReceipt.count({
    where: {
      ...unsent,
      legs: {
        none: { OR: [{ status }, { attempts: { some: { status } } }] }
      }
    }
  })
  throw new ConflictError(
    `${unresolved === 1 ? '1 payment or automatic forward' : `${unresolved} payments or automatic forwards`} from this wallet did not finish in over 30 days. Remove it in the web app, which says what that leaves behind.`,
    {
      reason: 'UNRESOLVED_PAYMENTS',
      unresolved,
      unknownResult: unresolved - onlyUnsent,
      notForwarded,
      cards
    }
  )
}

/** The sats a wallet says it holds, or null when it gives no usable answer. */
async function readHeldSats(wallet: RemoteWallet): Promise<number | null> {
  const reading = await withTimeout(
    readWalletBalance(wallet),
    BALANCE_WAIT_MS,
    'The wallet did not answer in time'
  ).catch(err => {
    logger.warn({ err, walletId: wallet.id }, 'wallet.remove_balance_unknown')
    return null
  })
  // An answer that is not an amount of sats says nothing about what it holds.
  return Number.isSafeInteger(reading) && reading! >= 0 ? reading : null
}

/**
 * Refuses to remove a wallet that holds sats, or that does not answer, until
 * the caller confirms exactly what was read. Leaves everything as it was.
 *
 * @throws {ConflictError} `details.balanceSats` is what to confirm: the sats,
 *   or null when the wallet did not answer.
 */
export async function assertBalanceConfirmed(
  wallet: RemoteWallet,
  request: Request
): Promise<void> {
  const balanceSats = await readHeldSats(wallet)
  if (balanceSats === 0) return
  const confirmed = request.headers.get(CONFIRM_BALANCE_HEADER)
  if (confirmed === String(balanceSats ?? 'unknown')) return

  throw new ConflictError(
    balanceSats === null
      ? 'This wallet did not answer, so it may still hold sats. Try again later, or remove it in the web app if you accept losing access to them.'
      : `This wallet still holds ${balanceSats.toLocaleString('en-US')} sats. Move them out first, or remove it in the web app if you accept losing access to them.`,
    { reason: 'BALANCE_NOT_CONFIRMED', balanceSats }
  )
}

/**
 * Refuses to delete an account while one of its wallets holds sats, or does not
 * answer, until the caller confirms exactly what was read: deleting it drops
 * the only connection many of these wallets have.
 *
 * Wallets the owner already removed (REVOKED) are not asked about again, so
 * removing one is always a way forward for a client that cannot confirm. An
 * archived wallet is expected to be silent: it only counts when it answers, or
 * when what we last knew says it holds sats.
 *
 * @throws {ConflictError} `details.wallets` is what to confirm, in order: the
 *   sats of each one, or null when it did not answer.
 */
export async function assertAccountBalanceConfirmed(
  userId: string,
  request: Request
): Promise<void> {
  const wallets = await prisma.remoteWallet.findMany({
    where: { userId, status: { not: 'REVOKED' } },
    orderBy: { id: 'asc' }
  })
  const read = await Promise.all(
    wallets.map(async wallet => {
      const balanceSats = await readHeldSats(wallet)
      const empty =
        balanceSats === 0 ||
        (balanceSats === null &&
          wallet.status === 'DEAD' &&
          !(await holdsProtectedBalance(wallet)))
      return empty ? [] : [{ id: wallet.id, name: wallet.name, balanceSats }]
    })
  )
  const held = read.flat()
  if (held.length === 0) return
  const expected = held.map(w => w.balanceSats ?? 'unknown').join(',')
  if (request.headers.get(CONFIRM_BALANCE_HEADER) === expected) return

  const list = held
    .map(({ name, balanceSats }) =>
      balanceSats === null
        ? `"${name}" did not answer and may still hold sats`
        : `"${name}" still holds ${balanceSats.toLocaleString('en-US')} sats`
    )
    .join('; ')
  throw new ConflictError(
    `Deleting your account would lose access to your wallets: ${list}. Move the sats out first, or remove those wallets in the web app if you accept losing them.`,
    { reason: 'BALANCE_NOT_CONFIRMED', wallets: held }
  )
}

/** What a removed wallet served, and the primary wallet that serves it now. */
export interface WalletMove {
  /** Null when there is no usable primary wallet: nothing serves them. */
  target: { id: string; name: string } | null
  cardIds: string[]
  usernames: string[]
}

/**
 * Hands the owner's cards and addresses of a wallet being removed to their
 * primary wallet. A card with no wallet of its own pays from the primary one,
 * so cards are only released; an address must name its wallet, so it is rebound
 * or, with no usable primary, left IDLE.
 *
 * Only the binding changes: a disabled or blocked card stays that way, and a
 * payment already made keeps its own `walletId`, so it is never looked up or
 * repeated in another wallet.
 *
 * `clearPrimaryWalletLinkToWallet` goes first: it leaves the primary address
 * IDLE when the wallet being removed is the primary one, and otherwise updates
 * the primary wallet's row. That lock keeps it from being removed at the same
 * time and leaving these addresses on a wallet that is gone.
 *
 * @throws {ConflictError} Through MCP, when the wallet serves any card or
 *   address, the primary one included: an assistant may not change which
 *   wallet a card spends from or an address pays into.
 */
export async function moveBindingsToPrimary(
  userId: string,
  walletId: string,
  request: Request,
  tx: Prisma.TransactionClient
): Promise<WalletMove> {
  if (request.headers.has(MCP_CALL_HEADER)) {
    const served = { userId, remoteWalletId: walletId }
    if (
      (await tx.card.count({ where: served })) +
        (await tx.lightningAddress.count({ where: served })) >
      0
    ) {
      throw new ConflictError(
        'This wallet still has cards or addresses. Remove it in the web app, which shows where they would move.',
        { reason: 'STILL_IN_USE' }
      )
    }
  }
  await clearPrimaryWalletLinkToWallet(userId, walletId, tx)
  const primaryId = await getPrimaryRemoteWalletIdForUser(userId, tx)
  const target = primaryId
    ? await tx.remoteWallet.findFirst({
        where: { id: primaryId, status: 'ACTIVE' },
        select: { id: true, name: true }
      })
    : null
  const cards = await tx.card.updateManyAndReturn({
    where: { userId, remoteWalletId: walletId },
    data: { remoteWalletId: null },
    select: { id: true }
  })
  const addresses = await tx.lightningAddress.updateManyAndReturn({
    where: { userId, remoteWalletId: walletId, mode: 'CUSTOM_NWC' },
    data: target
      ? { remoteWalletId: target.id }
      : { mode: 'IDLE', redirect: null, remoteWalletId: null },
    select: { username: true }
  })
  return {
    target,
    cardIds: cards.map(card => card.id),
    usernames: addresses.map(address => address.username)
  }
}

/** Records a finished removal, and refreshes the screens that list cards. */
export function announceRemoval(
  wallet: RemoteWallet,
  { target, cardIds, usernames }: WalletMove
): void {
  if (cardIds.length > 0) {
    eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })
  }
  const moved = [
    cardIds.length > 0 && `cards: ${cardIds.length}`,
    usernames.length > 0 && `addresses: ${usernames.length}`
  ].filter(Boolean)
  const where = target ? `now on "${target.name}"` : 'left without a wallet'
  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.NWC_WALLET_REMOVED,
    message:
      moved.length > 0
        ? `Wallet "${wallet.name}" removed (${moved.join(', ')} ${where})`
        : `Wallet "${wallet.name}" removed`,
    userId: wallet.userId,
    metadata: {
      walletId: wallet.id,
      wasPrimary: wallet.isDefault,
      movedToWalletId: target?.id ?? null,
      cardIds,
      usernames
    }
  })
}
