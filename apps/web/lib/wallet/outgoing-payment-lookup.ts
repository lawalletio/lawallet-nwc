import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import {
  listenerNwcRequest,
  type ResolvedListenerConfig
} from '@/lib/wallet/drivers/listener-transport'
import { asPreFlightCode } from '@/lib/wallet/payment-outcome'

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
   * - `EXPIRED`: the invoice expired. A wallet can answer this for any payment
   *   that has not settled, in flight or failed, so it says neither.
   * - `NOT_PAID`: the wallet rules the payment out. `state` is `failed` when it
   *   said so, absent when it knows no such payment.
   */
  | {
      outcome:
        'IN_FLIGHT' | 'UNCHECKED' | 'NO_EVIDENCE' | 'EXPIRED' | 'NOT_PAID'
      state?: string
      error?: unknown
    }

/**
 * Ask the source wallet what became of an outgoing payment. A wallet can
 * report a failure for a payment whose HTLC is still in flight or has settled,
 * and an HTLC can outlive its invoice, so a payment whose outcome is unknown is
 * paid again only on `NOT_PAID`, and one the wallet rejected itself only when
 * `rejectionStands`.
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
  if (tx?.state === 'failed') return { outcome: 'NOT_PAID', state: 'failed' }
  // `incoming` is the invoice itself, when the source wallet also issued it.
  // `accepted` is a hold invoice with the funds locked. Otherwise, unpaid, it
  // reads `pending` for as long as it lives, whatever became of the payment.
  if (tx?.type === 'incoming' && tx.state !== 'settled') {
    return {
      outcome: tx.state === 'accepted' ? 'IN_FLIGHT' : 'NO_EVIDENCE',
      state: tx.state
    }
  }
  if (tx?.state === 'expired') return { outcome: 'EXPIRED', state: 'expired' }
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

/**
 * Attempt error codes that record a lookup answering `failed`. The wallet may
 * stop saying so once the invoice expires. The second one belongs to an attempt
 * whose destination was changed afterwards.
 */
export const CONFIRMED_FAILED = 'payment_failed_confirmed'
export const DESTINATION_CHANGED = 'destination_changed'
export const DESTINATION_CHANGED_CONFIRMED = 'destination_changed_confirmed'

/** Whether a rejected attempt's own error code proves no money left. */
export function provesNotPaid(errorCode: string | null | undefined): boolean {
  return (
    errorCode === CONFIRMED_FAILED ||
    errorCode === DESTINATION_CHANGED_CONFIRMED ||
    asPreFlightCode(errorCode) !== null
  )
}

/**
 * Whether a payment the wallet rejected may be paid again, given what a lookup
 * says now. The rejection stands unless the lookup contradicts it. `EXPIRED`
 * could hide a payment still in flight, so there the rejection has to be proof
 * by itself.
 */
export function rejectionStands(
  lookup: OutgoingPaymentLookup,
  errorCode: string | null | undefined
): boolean {
  return (
    lookup.outcome === 'NOT_PAID' ||
    lookup.outcome === 'NO_EVIDENCE' ||
    (lookup.outcome === 'EXPIRED' && provesNotPaid(errorCode))
  )
}

/**
 * The error code to store for a fresh rejection. One that proves nothing by
 * itself is checked with the wallet right away, while it still tells a failed
 * payment from an expired one.
 */
export async function confirmRejection(
  bridge: ResolvedListenerConfig,
  connectionString: string,
  paymentHash: string,
  errorCode: string
): Promise<string> {
  if (provesNotPaid(errorCode)) return errorCode
  const lookup = await lookupOutgoingPayment(
    bridge,
    connectionString,
    paymentHash
  )
  return lookup.outcome === 'NOT_PAID' && lookup.state === 'failed'
    ? CONFIRMED_FAILED
    : errorCode
}

/** The wallet's own code when the listener passed one on, else the listener's. */
export function paymentErrorCode(result: {
  error?: { code: string; walletErrorCode?: string }
}): string | null {
  return result.error?.walletErrorCode ?? result.error?.code ?? null
}
