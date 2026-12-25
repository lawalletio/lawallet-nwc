'use client'

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAuth } from '@/components/admin/auth-context'
import { ApiClientError } from '@/lib/client/api-client'
import { PaymentUnconfirmedError } from '@/lib/client/nwc/errors'
import { checkPayment, type PayResult } from '@/lib/client/nwc/pay'
import {
  destinationDigest,
  dismissPayment,
  parseUnresolved,
  paymentMade,
  subscribeUnresolved,
  unresolvedSnapshot,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'

/** The signed-in account's payments that have no outcome yet. */
export function useUnresolvedPayments() {
  const { apiClient, pubkey } = useAuth()
  const account = pubkey ?? ''
  const snapshot = useSyncExternalStore(
    subscribeUnresolved,
    () => unresolvedSnapshot(account),
    () => ''
  )
  const payments = useMemo(() => parseUnresolved(snapshot), [snapshot])

  /**
   * The latest one to `destination` that still warns, or the one of the invoice
   * or order `id`, which cannot be paid without settling it first.
   */
  function to(
    destination: string | null | undefined,
    id?: string | null
  ): UnresolvedPayment | null {
    if (!destination) return null
    const digest = destinationDigest(destination)
    return (
      payments.findLast(p => id && (p.id === id || p.orderId === id)) ??
      payments.findLast(p => p.to === digest && !p.passed) ??
      null
    )
  }

  /**
   * Finds out what became of a payment, as `checkPayment` does. For a cash-out
   * the provider is asked first, and gets the proof when the wallet has it; the
   * preimage is empty when only the provider or this browser knows.
   */
  const check = useCallback(
    async (payment: UnresolvedPayment): Promise<PayResult | null> => {
      const order = payment.orderId && `/api/wallet/swaps/${payment.orderId}`
      if (order) {
        const seen = await apiClient
          .get<{ paidAt: string | null; status: string }>(order)
          .catch(() => null)
        if (seen?.paidAt || seen?.status === 'COMPLETED') {
          paymentMade(payment)
          return { preimage: '', feesPaidSats: 0 }
        }
      }
      const paid = await checkPayment(payment, walletId =>
        apiClient
          .get<{ connectionString: string }>(
            `/api/remote-wallets/${walletId}/connection-string`
          )
          .then(wallet => wallet.connectionString)
          .catch(err => {
            // The wallet was removed: only its own history can tell.
            throw err instanceof ApiClientError && err.status === 404
              ? new PaymentUnconfirmedError(payment.id, { cause: err })
              : err
          })
      )
      if (paid?.preimage && order) {
        // Paid either way; the provider check catches up without the proof.
        await apiClient
          .post(`${order}/paid`, { preimage: paid.preimage })
          .catch(() => {})
      }
      return paid
    },
    [apiClient]
  )

  return { account, payments, to, check, dismiss: dismissPayment }
}
