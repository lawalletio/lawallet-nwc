'use client'

import { ArrowDownLeft, ArrowUpRight } from 'lucide-react'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import type { WalletPaymentCue } from '@/lib/client/hooks/use-wallet-payment-notice'

export function PaymentNotice({
  cue,
  amountLabel,
  unit,
  hideAmount = false
}: {
  cue: WalletPaymentCue
  amountLabel: string
  unit: string
  hideAmount?: boolean
}) {
  const t = useT()
  const incoming = cue.type === 'incoming'
  const Icon = incoming ? ArrowDownLeft : ArrowUpRight
  const title = incoming ? t.shared.tx.received : t.shared.tx.sent

  // A floating pill, like the kit's toast: a state-tinted disc, what happened,
  // then the signed amount. Received is success; sent stays white.
  return (
    <div
      role="status"
      aria-atomic="true"
      className="animate-payment-notice lw-float inline-flex max-w-full items-center gap-2.5 rounded-pill py-1.5 pl-1.5 pr-5"
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-full',
          incoming
            ? 'bg-success/15 text-success'
            : 'bg-white/10 text-foreground'
        )}
      >
        <Icon className="size-4" aria-hidden />
      </span>
      <span className="text-sm font-semibold text-foreground">{title}</span>
      {hideAmount ? (
        <span className="text-sm font-semibold tabular-nums text-muted-foreground">
          •••••
        </span>
      ) : (
        <>
          <span
            className={cn(
              'text-sm font-semibold tabular-nums',
              incoming ? 'text-success' : 'text-foreground'
            )}
          >
            {incoming ? '+' : '−'}
            {amountLabel}
          </span>
          <span className="-ml-1 text-sm text-muted-foreground">{unit}</span>
        </>
      )}
    </div>
  )
}
