import { reviewExpiredAttempt } from '@/app/api/cards/[id]/scan/cb/actions/pay'
import { logger } from '@/lib/logger'
import { reconcile as reconcileMcpPayment } from '@/lib/mcp/wallet-tools'
import { prisma } from '@/lib/prisma'
import { lookUpWithdrawLink } from '@/lib/withdraw-links/reconcile'

/**
 * Asks the wallet once, read-only, what became of all its payments with no
 * final result, each through the lookup its own screens use: only what that lookup
 * takes as proof settles or releases one. Never sends a payment.
 *
 * Automatic forwards are left to their own reconciler, which looks them up on
 * every run while the wallet is active and its forwarding is on.
 *
 * Returns how many could not be asked about. A wallet that does not answer in
 * the few seconds each lookup waits was asked.
 *
 * ponytail: all at once, over the one connection the wallet has here; batch
 * them if a wallet ever piles up hundreds.
 */
export async function reviewOpenPayments(walletId: string): Promise<number> {
  const status = { in: ['PENDING' as const, 'UNKNOWN' as const] }
  const [cards, links, sent] = await Promise.all([
    prisma.cardPaymentAttempt.findMany({ where: { walletId, status } }),
    prisma.withdrawLink.findMany({ where: { walletId, status: 'PENDING' } }),
    prisma.mcpPayment.findMany({
      where: { walletId, status },
      include: { grant: { include: { client: { select: { name: true } } } } }
    })
  ])
  const reviews = await Promise.allSettled([
    ...cards.map(reviewExpiredAttempt),
    // Even if it was looked up a moment ago: the owner is waiting to decide.
    ...links.map(async link => {
      const { skipped } = await lookUpWithdrawLink(link, { evenIfNotDue: true })
      return !skipped
    }),
    ...sent.map(({ grant, ...payment }) =>
      reconcileMcpPayment(payment, {
        id: grant.id,
        clientName: grant.client.name,
        limitSats: grant.spendLimitSats ?? 0
      })
    )
  ])
  let unchecked = 0
  for (const review of reviews) {
    if (review.status === 'fulfilled') {
      if (review.value === false) unchecked++
    } else {
      unchecked++
      logger.warn(
        { err: review.reason, walletId },
        'wallet.remove_review_failed'
      )
    }
  }
  return unchecked
}
