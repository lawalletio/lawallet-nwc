import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import type { PaymentSentEvent } from '../shared'

/**
 * The proxy forward attempt this payment may settle. An older or already
 * rejected attempt counts: the wallet reporting it paid is the proof the proxy
 * reconciler waits for. So does a SUCCEEDED one, which nothing below changes:
 * skipping it would let a second delivery settle an older rejected attempt.
 */
export async function findAttempt(event: PaymentSentEvent) {
  if (!event.payment.preimage) return null
  return prisma.proxyForwardAttempt.findFirst({
    where: { paymentHash: event.payment.paymentHash.toLowerCase() },
    orderBy: { createdAt: 'desc' }
  })
}

/**
 * Marks the attempt SUCCEEDED when the proxy wallet itself reported it with a
 * valid preimage. `handled` is false when it did not (another wallet, or a
 * preimage that does not prove the hash): the event may still belong to
 * another domain. `proxyPaymentId` is the payment to reconcile, if it moved.
 */
export async function settleFromPaymentSent(
  event: PaymentSentEvent,
  attempt: NonNullable<Awaited<ReturnType<typeof findAttempt>>>
): Promise<{ handled: boolean; proxyPaymentId: string | null }> {
  const preimage = event.payment.preimage!
  const proxyConfig = await prisma.proxyServiceConfig.findUnique({
    where: { id: 'default' },
    select: { walletId: true }
  })
  if (
    proxyConfig?.walletId !== event.walletId ||
    !preimageMatchesPaymentHash(preimage, attempt.paymentHash)
  ) {
    logger.error(
      {
        paymentHash: event.payment.paymentHash.toLowerCase(),
        attemptId: attempt.id
      },
      'nwc.proxy_payment_sent_preimage_mismatch'
    )
    reportError('nwc.proxy_payment_sent_preimage_mismatch', 'nwc-webhook')
    return { handled: false, proxyPaymentId: null }
  }

  const transitioned = await prisma.$transaction(async tx => {
    // Payment row before its attempt, the order the owner's destination
    // change locks them in. Taking the attempt first lets the two wait
    // on each other until Postgres aborts one.
    await tx.$queryRaw`
      SELECT 1 FROM "ProxyPayment"
       WHERE "id" = ${attempt.proxyPaymentId} FOR UPDATE
    `
    const result = await tx.proxyForwardAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: {
        status: 'SUCCEEDED',
        preimage: preimage.toLowerCase(),
        routingFeeMsats: BigInt(event.payment.feesPaidMsats ?? 0),
        resolvedAt: new Date(),
        errorCode: null,
        errorMessage: null
      }
    })
    if (result.count === 0) return false
    await tx.proxyPayment.updateMany({
      where: {
        id: attempt.proxyPaymentId,
        status: { notIn: ['COMPLETED', 'EXPIRED'] }
      },
      data: {
        status: 'FORWARDING',
        nextRetryAt: new Date()
      }
    })
    return true
  })
  return {
    handled: true,
    proxyPaymentId: transitioned ? attempt.proxyPaymentId : null
  }
}
