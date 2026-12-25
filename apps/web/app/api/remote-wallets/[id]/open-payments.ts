import { reviewExpiredAttempt } from '@/app/api/cards/[id]/scan/cb/actions/pay'
import { logger } from '@/lib/logger'
import { reconcile as reconcileMcpPayment } from '@/lib/mcp/wallet-tools'
import { prisma } from '@/lib/prisma'
import { reconcileWithdrawLink } from '@/lib/withdraw-links/reconcile'

/** Newest payments of each kind looked up per call. */
const MAX_LOOKUPS = 5

/**
 * Asks the wallet once, read-only, what became of its payments with no final
 * result, each through the lookup its own screens use: only what that lookup
 * takes as proof settles or releases one. Never sends a payment.
 *
 * Automatic forwards are left to their own reconciler, which looks them up on
 * every run while the wallet is active and its forwarding is on.
 */
export async function reviewOpenPayments(walletId: string): Promise<void> {
  const status = { in: ['PENDING' as const, 'UNKNOWN' as const] }
  const newest = {
    orderBy: { createdAt: 'desc' as const },
    take: MAX_LOOKUPS
  }
  const [cards, links, sent] = await Promise.all([
    prisma.cardPaymentAttempt.findMany({
      where: { walletId, status },
      ...newest
    }),
    prisma.withdrawLink.findMany({
      where: { walletId, status: 'PENDING' },
      ...newest
    }),
    prisma.mcpPayment.findMany({
      where: { walletId, status },
      include: { grant: { include: { client: { select: { name: true } } } } },
      ...newest
    })
  ])
  const reviews = await Promise.allSettled([
    ...cards.map(reviewExpiredAttempt),
    ...links.map(reconcileWithdrawLink),
    ...sent.map(({ grant, ...payment }) =>
      reconcileMcpPayment(payment, {
        id: grant.id,
        clientName: grant.client.name,
        limitSats: grant.spendLimitSats ?? 0
      })
    )
  ])
  for (const review of reviews) {
    if (review.status === 'rejected') {
      logger.warn(
        { err: review.reason, walletId },
        'wallet.remove_review_failed'
      )
    }
  }
}
