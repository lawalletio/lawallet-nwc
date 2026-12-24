import type { Prisma } from '@/lib/generated/prisma'

/** Back to the first stage, where the proxy wallet is asked about the payer. */
export const ASK_WALLET_AGAIN = {
  status: 'PENDING_INBOUND',
  sourcePaidAt: null,
  sourcePreimage: null,
  lastError: null
} satisfies Prisma.ProxyPaymentUpdateManyMutationInput

/**
 * Record that the payer paid a proxy invoice, and let the payment go on.
 *
 * A payer can pay moments before the invoice expires and the proof arrive after
 * the reconciler gave up on it (`late`). Such a payment stopped holding the
 * proxy credential in place, so the wallet configured now may not be the one
 * that was paid: it goes back to the first stage and is forwarded only once
 * that wallet confirms it. `null`: already settled.
 */
export async function settleSourceInvoice(
  tx: Prisma.TransactionClient,
  source: {
    invoiceId: string
    proxyPaymentId: string
    preimage: string
    paidAt: Date
  }
): Promise<'settled' | 'late' | null> {
  const id = source.proxyPaymentId
  const paid = {
    status: 'PAID',
    preimage: source.preimage,
    paidAt: source.paidAt
  } as const
  const settled = await tx.invoice.updateMany({
    where: { id: source.invoiceId, status: 'PENDING' },
    data: paid
  })
  const reopened =
    settled.count === 0
      ? await tx.invoice.updateMany({
          where: { id: source.invoiceId, status: 'EXPIRED' },
          data: paid
        })
      : { count: 0 }
  const late = await tx.proxyPayment.updateMany({
    where: {
      id,
      status: {
        in:
          reopened.count > 0
            ? ['EXPIRED', 'PENDING_INBOUND', 'BLOCKED']
            : ['EXPIRED']
      }
    },
    data: { ...ASK_WALLET_AGAIN, nextRetryAt: new Date() }
  })
  if (late.count > 0) return 'late'
  if (settled.count === 0) return null
  await tx.proxyPayment.update({
    where: { id },
    data: {
      sourcePaidAt: source.paidAt,
      sourcePreimage: source.preimage,
      nextRetryAt: new Date(),
      lastError: null
    }
  })
  await tx.proxyPayment.updateMany({
    where: { id, status: { in: ['PENDING_INBOUND', 'BLOCKED'] } },
    data: { status: 'READY_TO_FORWARD' }
  })
  return 'settled'
}
