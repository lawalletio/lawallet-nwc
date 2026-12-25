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
  /**
   * - `IN_FLIGHT`: in flight, or reported settled without a preimage that
   *   proves it.
   * - `UNCHECKED`: the wallet could not be asked, so the payment may yet settle.
   * - `NO_EVIDENCE`: the wallet answered, but not about this payment. Enough to
   *   let the wallet's own rejection stand, never to write off a payment whose
   *   outcome is unknown.
   * - `NOT_PAID`: the wallet rules the payment out.
   */
  | {
      outcome: 'IN_FLIGHT' | 'UNCHECKED' | 'NO_EVIDENCE' | 'NOT_PAID'
      state?: string
      error?: unknown
    }

/**
 * Ask the source wallet what became of an outgoing payment. A wallet can
 * report a failure for a payment whose HTLC is still in flight or has settled,
 * and an HTLC can outlive its invoice, so a payment whose outcome is unknown is
 * paid again only on `NOT_PAID`, and one the wallet rejected itself only on
 * `NOT_PAID` or `NO_EVIDENCE`.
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
    // A busy wallet, a bridge that is down or no answer at all says nothing
    // about the payment.
    if (
      !(error instanceof DriverRemoteError) ||
      TRANSIENT_WALLET_ERRORS.has(error.code ?? '')
    ) {
      return { outcome: 'UNCHECKED', error }
    }
    // Only "no such payment" rules it out. A wallet that refuses the lookup,
    // or cannot do one, has not said the money stayed.
    return error.code === 'NOT_FOUND'
      ? { outcome: 'NOT_PAID' }
      : { outcome: 'NO_EVIDENCE', error }
  }
  if (tx?.state === 'failed' || tx?.state === 'expired') {
    return { outcome: 'NOT_PAID' }
  }
  // `incoming` is the invoice itself, when the source wallet also issued it.
  // `accepted` is a hold invoice with the funds locked. Otherwise, unpaid, it
  // reads `pending` for as long as it lives, whatever became of the payment.
  if (tx?.type === 'incoming' && tx.state !== 'settled') {
    return {
      outcome: tx.state === 'accepted' ? 'IN_FLIGHT' : 'NO_EVIDENCE',
      state: tx.state
    }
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
