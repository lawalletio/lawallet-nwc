'use client'

import { useEffect } from 'react'
import { PaymentNotice } from '@/components/wallet/home/payment-notice'
import type { WalletPaymentCue } from '@/lib/client/hooks/use-wallet-payment-notice'
import { playPaymentCueSound } from '@/lib/client/payment-sound'

/**
 * Layout-level payment cue. Drops in over the screen's header, like a toast,
 * positioned absolutely so it does not take flow space on home, receive, or
 * any other `/wallet` screen the NWC provider wraps.
 */
export function WalletPaymentNoticeOverlay({
  cue
}: {
  cue: WalletPaymentCue | null
}) {
  useEffect(() => {
    if (!cue) return
    playPaymentCueSound(cue.id)
  }, [cue])

  if (!cue) return null

  return (
    <div className="pointer-events-none absolute inset-x-0 top-[calc(0.75rem+env(safe-area-inset-top))] z-30 flex justify-center px-4">
      <PaymentNotice
        key={cue.id}
        cue={cue}
        amountLabel={cue.amountSats.toLocaleString()}
        unit="sats"
      />
    </div>
  )
}
