import type { NwcWebhookPayload } from '@/lib/validation/schemas'

export type PaymentReceivedEvent = Extract<
  NwcWebhookPayload,
  { type: 'payment_received' }
>
export type PaymentSentEvent = Extract<
  NwcWebhookPayload,
  { type: 'payment_sent' }
>

export function webhookLogMetadata(
  event: Extract<NwcWebhookPayload, { payment: unknown }>
) {
  return {
    // RemoteWallet.id of the NWC connection that reported the payment.
    remoteWalletId: event.walletId,
    eventKey: event.eventKey,
    paymentHash: event.payment.paymentHash,
    amountMsats: event.payment.amountMsats ?? null,
    feesPaidMsats: event.payment.feesPaidMsats ?? null,
    settledAt: event.payment.settledAt ?? null,
    recovered: event.recovered ?? false,
    source: 'nwc_listener'
  }
}

export function msatsToSats(msats: number | undefined): number {
  return Math.floor((msats ?? 0) / 1000)
}
