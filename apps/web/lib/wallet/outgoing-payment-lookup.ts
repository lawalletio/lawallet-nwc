import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import {
  listenerNwcRequest,
  type ResolvedListenerConfig
} from '@/lib/wallet/drivers/listener-transport'

/** Wallet answers that say nothing about the payment: ask again later. */
const TRANSIENT_WALLET_ERRORS = new Set(['RATE_LIMITED', 'INTERNAL'])

export type OutgoingPaymentLookup =
  /** Paid: the preimage matches the payment hash. */
  | { outcome: 'SETTLED'; preimage: string; feesPaidMsats: number }
  /** In flight, or reported settled without a preimage that proves it. */
  | { outcome: 'IN_FLIGHT'; state?: string }
  /** The wallet could not be asked, so the payment may yet settle. */
  | { outcome: 'UNCHECKED'; error: unknown }
  /** The wallet answered and nothing says the money went out. */
  | { outcome: 'NOT_PAID' }

/**
 * Ask the source wallet what became of an outgoing payment. A wallet can
 * report a failure for a payment whose HTLC is still in flight or has settled,
 * and an HTLC can outlive its invoice, so only `NOT_PAID` permits paying the
 * same money again.
 */
export async function lookupOutgoingPayment(
  bridge: ResolvedListenerConfig,
  connectionString: string,
  paymentHash: string
): Promise<OutgoingPaymentLookup> {
  let tx:
    | {
        type?: string
        state?: string
        preimage?: string
        fees_paid?: number
      }
    | undefined
  try {
    tx = await listenerNwcRequest(bridge, {
      connectionString,
      method: 'lookup_invoice',
      params: { payment_hash: paymentHash }
    })
  } catch (error) {
    // The wallet answered that it does not know the payment (or cannot look
    // one up). A busy wallet, a bridge that is down or no answer at all says
    // nothing about the payment.
    if (
      error instanceof DriverRemoteError &&
      !TRANSIENT_WALLET_ERRORS.has(error.code ?? '')
    ) {
      return { outcome: 'NOT_PAID' }
    }
    return { outcome: 'UNCHECKED', error }
  }
  if (tx?.state === 'failed' || tx?.state === 'expired') {
    return { outcome: 'NOT_PAID' }
  }
  // `incoming` is the invoice itself, when the source wallet also issued it:
  // unpaid, it reads `pending` for as long as it lives, and its issuer knows
  // the preimage either way.
  if (tx?.type === 'incoming' && tx.state !== 'settled') {
    return { outcome: 'NOT_PAID' }
  }
  // Settled, or a wallet that reports settlement through the preimage alone.
  if (
    tx?.state === 'pending' ||
    !tx?.preimage ||
    !preimageMatchesPaymentHash(tx.preimage, paymentHash)
  ) {
    return { outcome: 'IN_FLIGHT', state: tx?.state }
  }
  return {
    outcome: 'SETTLED',
    preimage: tx.preimage,
    feesPaidMsats: tx.fees_paid ?? 0
  }
}
