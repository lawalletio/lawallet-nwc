'use client'

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAuth } from '@/components/admin/auth-context'
import { checkPayment, type PayResult } from '@/lib/client/nwc/pay'
import {
  destinationDigest,
  parseUnresolved,
  resolvePayment,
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

  /** The oldest one to `destination`. */
  function to(destination: string | null | undefined) {
    if (!destination) return null
    const digest = destinationDigest(destination)
    return payments.find(p => p.to === digest) ?? null
  }

  /**
   * Finds out what became of a payment, as `checkPayment` does. For a cash-out
   * the provider is asked first, and gets the proof when the wallet has it; the
   * preimage is empty when only the provider knows.
   */
  const check = useCallback(
    async (payment: UnresolvedPayment): Promise<PayResult | null> => {
      const order = payment.orderId && `/api/wallet/swaps/${payment.orderId}`
      if (order) {
        const seen = await apiClient
          .get<{ paidAt: string | null; status: string }>(order)
          .catch(() => null)
        if (seen?.paidAt || seen?.status === 'COMPLETED') {
          resolvePayment(payment)
          return { preimage: '', feesPaidSats: 0 }
        }
      }
      const paid = await checkPayment(payment, walletId =>
        apiClient
          .get<{ connectionString: string }>(
            `/api/remote-wallets/${walletId}/connection-string`
          )
          .then(wallet => wallet.connectionString)
      )
      if (paid && order) {
        // Paid either way; the provider check catches up without the proof.
        await apiClient
          .post(`${order}/paid`, { preimage: paid.preimage })
          .catch(() => {})
      }
      return paid
    },
    [apiClient]
  )

  return { account, payments, to, check }
}
