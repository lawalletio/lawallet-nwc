import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { emitForwardingUpdated } from '@/lib/remote-wallet-forwarding/service'
import type { PaymentSentEvent } from '../shared'

/**
 * The forwarding attempt this wallet's payment may settle. An older or
 * already rejected attempt counts: the wallet reporting it paid is the proof
 * the forwarding reconciler waits for. So does a SUCCEEDED one, which nothing
 * below changes: skipping it would let a second delivery settle an older
 * rejected attempt.
 */
export async function findAttempt(event: PaymentSentEvent) {
  if (!event.payment.preimage) return null
  return prisma.remoteWalletForwardAttempt.findFirst({
    where: {
      paymentHash: event.payment.paymentHash.toLowerCase(),
      leg: { receipt: { walletId: event.walletId } }
    },
    orderBy: { createdAt: 'desc' }
  })
}

/** Marks the attempt SUCCEEDED. Returns the receipt to reconcile, if it moved. */
export async function settleFromPaymentSent(
  event: PaymentSentEvent,
  attempt: NonNullable<Awaited<ReturnType<typeof findAttempt>>>
): Promise<string | null> {
  const paymentHash = event.payment.paymentHash.toLowerCase()
  const preimage = event.payment.preimage!
  if (!preimageMatchesPaymentHash(preimage, paymentHash)) {
    logger.error(
      { paymentHash, attemptId: attempt.id, walletId: event.walletId },
      'nwc.remote_wallet_forward_preimage_mismatch'
    )
    reportError('nwc.remote_wallet_forward_preimage_mismatch', 'nwc-webhook')
    return null
  }
  // Read only now that the attempt is known to exist: joining it into the
  // lookup costs every `payment_sent` a second statement.
  const { receiptId } = await prisma.remoteWalletForwardLeg.findUniqueOrThrow({
    where: { id: attempt.legId },
    select: { receiptId: true }
  })
  const transitioned = await prisma.$transaction(async tx => {
    const updated = await tx.remoteWalletForwardAttempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: {
        status: 'SUCCEEDED',
        preimage: preimage.toLowerCase(),
        routingFeeMsats: BigInt(event.payment.feesPaidMsats ?? 0),
        errorCode: null,
        errorMessage: null,
        resolvedAt: new Date()
      }
    })
    if (updated.count === 0) return false
    await tx.remoteWalletForwardReceipt.update({
      where: { id: receiptId },
      data: { nextRetryAt: new Date(), lastError: null }
    })
    return true
  })
  if (transitioned) emitForwardingUpdated()
  return transitioned ? receiptId : null
}
