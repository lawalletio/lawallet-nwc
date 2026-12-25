import type { Prisma, RemoteWallet } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { readWalletBalance } from '@/lib/wallet/last-balance'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import { ConflictError } from '@/types/server/errors'

/**
 * The balance the owner saw and accepted to leave behind: the exact sats, or
 * `unknown`. A header on purpose: MCP tools neither offer nor forward one, so
 * an agent can only remove an empty wallet.
 */
export const CONFIRM_BALANCE_HEADER = 'x-confirm-balance'

/** How long a removal waits for the wallet to say what it holds. */
const BALANCE_WAIT_MS = 5000

/**
 * Refuses while a payment out of the wallet has no final result: only this
 * wallet can say how that payment ended.
 */
export async function assertNoOpenPayments(
  walletId: string,
  client: Prisma.TransactionClient = prisma
): Promise<void> {
  const status = { in: ['PENDING' as const, 'UNKNOWN' as const] }
  const select = { id: true }
  const open =
    ((await client.cardPaymentAttempt.findFirst({
      where: { walletId, status },
      select
    })) &&
      'A card payment') ||
    ((await client.remoteWalletForwardAttempt.findFirst({
      where: { status, leg: { receipt: { walletId } } },
      select
    })) &&
      'An automatic forward') ||
    ((await client.withdrawLink.findFirst({
      where: { walletId, status: 'PENDING' },
      select
    })) &&
      'A withdraw link payment') ||
    ((await client.mcpPayment.findFirst({
      where: { walletId, status },
      select
    })) &&
      'A payment sent by a connected assistant')
  if (open) {
    throw new ConflictError(
      `${open} from this wallet has no final result yet, and only this wallet can tell how it ended. Try again once it is resolved.`,
      { reason: 'OPEN_PAYMENT' }
    )
  }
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
  const balanceSats = await withTimeout(
    readWalletBalance(wallet),
    BALANCE_WAIT_MS,
    'The wallet did not answer in time'
  ).catch(err => {
    logger.warn({ err, walletId: wallet.id }, 'wallet.remove_balance_unknown')
    return null
  })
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
