import { after } from 'next/server'
import { prisma } from '@/lib/prisma'
import { eventBus } from '@/lib/events/event-bus'
import {
  ActivityEvent,
  invoiceLogMetadata,
  logActivity
} from '@/lib/activity-log'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { publishInvoiceZapReceipt } from '@/lib/nostr/zap-receipts'
import {
  msatsToSats,
  webhookLogMetadata,
  type PaymentReceivedEvent
} from './shared'

/**
 * Settles the invoice a `payment_received` proves paid. Returns the proxy
 * payment to reconcile, if the invoice was a proxy's source invoice.
 */
export async function settleFromPaymentReceived(
  event: PaymentReceivedEvent
): Promise<string | null> {
  const paymentHash = event.payment.paymentHash.toLowerCase()

  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.NWC_PAYMENT_RECEIVED,
    message: `NWC payment received (${msatsToSats(event.payment.amountMsats)} sats)`,
    metadata: webhookLogMetadata(event)
  })

  const invoice = await prisma.invoice.findUnique({
    where: { paymentHash },
    include: { proxyPayment: true }
  })
  // Unknown hash (not one of our minted invoices) or already settled —
  // nothing to apply, still 200 so listener retries are no-ops.
  if (!invoice) return null
  const paidAt = event.payment.settledAt
    ? new Date(event.payment.settledAt * 1000)
    : new Date()
  const preimage = event.payment.preimage ?? null

  // The reporting wallet can be the address owner's own NWC service, so a
  // notification only proves payment when it carries the preimage of this
  // hash. Without it the invoice stays PENDING; the LUD-21 verify poll or the
  // settlement sweep (which apply the same rule) can still settle it later.
  if (!preimage || !preimageMatchesPaymentHash(preimage, paymentHash)) {
    logger.warn(
      { paymentHash, walletId: event.walletId, hasPreimage: !!preimage },
      'nwc.payment_received_unproven_preimage'
    )
    if (invoice.proxyPayment && preimage) {
      reportError('nwc.proxy_payment_received_preimage_mismatch', 'nwc-webhook')
    }
    return null
  }

  // New LUD-16 rows retain the issuing RemoteWallet. A listener event from a
  // different wallet must never settle it or publish its zap receipt; legacy
  // invoices without this link keep their established compatibility path.
  if (
    !invoice.proxyPayment &&
    invoice.remoteWalletId &&
    invoice.remoteWalletId !== event.walletId
  ) {
    logger.warn(
      {
        paymentHash,
        invoiceWalletId: invoice.remoteWalletId,
        eventWalletId: event.walletId
      },
      'nwc.webhook_invoice_wallet_mismatch'
    )
    return null
  }

  if (invoice.proxyPayment) {
    const proxyPayment = invoice.proxyPayment
    const proxyConfig = await prisma.proxyServiceConfig.findUnique({
      where: { id: 'default' },
      select: { walletId: true }
    })
    if (!proxyConfig || proxyConfig.walletId !== event.walletId) return null
    if (
      event.payment.amountMsats !== undefined &&
      BigInt(event.payment.amountMsats) !== proxyPayment.grossAmountMsats
    ) {
      logger.error(
        { paymentHash, walletId: event.walletId },
        'nwc.proxy_payment_received_amount_mismatch'
      )
      reportError('nwc.proxy_payment_received_amount_mismatch', 'nwc-webhook')
      return null
    }
    // The payer can pay moments before the invoice expires and the proof arrive
    // after the reconciler gave up on it. The money is in the proxy wallet, so
    // an EXPIRED payment goes back to the queue.
    const wasExpired = proxyPayment.status === 'EXPIRED'
    if (invoice.status === 'PAID' && !wasExpired) {
      return proxyPayment.status !== 'COMPLETED' ? proxyPayment.id : null
    }
    const transitioned = await prisma.$transaction(async tx => {
      const source = await tx.invoice.updateMany({
        where: { id: invoice.id, status: { in: ['PENDING', 'EXPIRED'] } },
        data: { status: 'PAID', preimage, paidAt }
      })
      if (source.count === 0) {
        // Settled by another path that left the payment behind.
        const revived = await tx.proxyPayment.updateMany({
          where: { id: proxyPayment.id, status: 'EXPIRED' },
          data: {
            status: 'READY_TO_FORWARD',
            sourcePaidAt: invoice.paidAt ?? paidAt,
            sourcePreimage: preimage,
            nextRetryAt: new Date(),
            lastError: null
          }
        })
        return revived.count > 0
      }
      await tx.proxyPayment.update({
        where: { id: proxyPayment.id },
        data: {
          sourcePaidAt: paidAt,
          sourcePreimage: preimage,
          nextRetryAt: new Date(),
          lastError: null
        }
      })
      await tx.proxyPayment.updateMany({
        where: {
          id: proxyPayment.id,
          status: { in: ['PENDING_INBOUND', 'BLOCKED', 'EXPIRED'] }
        },
        data: { status: 'READY_TO_FORWARD' }
      })
      return true
    })
    if (!transitioned) return proxyPayment.id
    if (wasExpired) {
      logger.warn(
        { paymentHash, proxyPaymentId: proxyPayment.id },
        'nwc.proxy_payment_settled_after_expiry'
      )
    }
  } else {
    if (invoice.status === 'PAID') return null
    await prisma.invoice.update({
      where: { paymentHash },
      data: { status: 'PAID', preimage, paidAt }
    })
  }

  logger.info(
    { paymentHash, walletId: event.walletId },
    'nwc.webhook_invoice_paid'
  )
  eventBus.emit({ type: 'invoices:updated', timestamp: Date.now() })
  if (!invoice.proxyPayment && invoice.zapRequest) {
    // The listener is the authoritative receive signal for NIP-57. This work
    // is deliberately detached from the HMAC response; retries use a durable
    // invoice lease and never block acknowledgement of the payment event.
    after(() => publishInvoiceZapReceipt(invoice.id))
  }
  logActivity.fireAndForget({
    category: 'INVOICE',
    event: ActivityEvent.INVOICE_PAID,
    message: `Invoice paid via NWC listener (${invoice.amountSats} sats)`,
    userId: invoice.userId,
    metadata: {
      ...invoiceLogMetadata({ ...invoice, status: 'PAID', preimage, paidAt }),
      // Which NWC connection (RemoteWallet.id) reported the payment, and
      // whether it arrived via downtime catch-up rather than the live stream.
      remoteWalletId: event.walletId,
      recovered: event.recovered ?? false,
      source: 'nwc_listener'
    }
  })
  return invoice.proxyPayment?.id ?? null
}
