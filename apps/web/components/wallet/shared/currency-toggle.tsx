'use client'

import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import type { Currency } from '@/lib/client/currencies-store'
import { currencyUnitLabel } from '@/lib/client/format-sats'

/**
 * Pill toggle for the wallet's active display currencies. Shared by the send
 * and receive amount keypads, the send/receive receipts and the home balance,
 * so every screen switches units the same way.
 */
export function CurrencyToggle({
  currencies,
  value,
  onChange,
  className
}: {
  currencies: Currency[]
  value: string
  onChange: (next: string) => void
  className?: string
}) {
  const t = useT()
  if (currencies.length <= 1) return null

  return (
    <div
      role="group"
      aria-label={t.shared.currencyToggle}
      className={cn(
        'lw-inset flex max-w-full items-center gap-0.5 overflow-x-auto rounded-pill p-1',
        className
      )}
    >
      {currencies.map(currency => {
        const active = value === currency.code
        const label = currencyUnitLabel(currency.code)
        return (
          <button
            key={currency.code}
            type="button"
            onClick={() => onChange(currency.code)}
            aria-pressed={active}
            className={cn(
              // 36px tall in a 44px bar; the pseudo-element stretches the
              // touch target over the bar's padding.
              'relative h-9 min-w-11 shrink-0 rounded-pill px-3.5 text-[13px] font-semibold transition-[transform,translate,scale,rotate,background-color,color] duration-140 ease-ui after:absolute after:inset-x-0 after:-inset-y-1 active:scale-[0.96] active:duration-80',
              active
                ? 'bg-primary/24 text-foreground inset-ring inset-ring-primary/50'
                : 'text-muted-foreground hover:bg-white/8 hover:text-foreground'
            )}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
}
