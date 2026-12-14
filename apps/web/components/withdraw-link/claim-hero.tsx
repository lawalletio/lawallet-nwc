'use client'

import { Clock } from 'lucide-react'
import { amountSizeClass } from '@/components/wallet/shared/amount-display'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const d = Math.floor(total / 86_400)
  const h = Math.floor((total % 86_400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (d > 0) return `${d}d ${h}h`
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

/**
 * The page's hero, the one centred block: an eyebrow, the amount as the
 * largest thing on screen, the sender's note and (while claimable) a live
 * countdown that turns to the warning colour, clock and words kept, in its
 * last five minutes.
 */
export function ClaimHero({
  amountSats,
  description,
  remainingMs,
  dimmed = false
}: {
  amountSats: number
  description: string | null
  /** Null hides the countdown (not claimable, or clock not mounted yet). */
  remainingMs: number | null
  dimmed?: boolean
}) {
  const t = useT().withdrawLink
  const urgent = remainingMs !== null && remainingMs < 5 * 60_000
  const amount = amountSats.toLocaleString()

  return (
    <div
      className={cn(
        'flex flex-col items-center text-center transition-opacity duration-300',
        dimmed && 'opacity-60'
      )}
    >
      <p className="lw-label lw-label-slashes">{t.eyebrow}</p>

      <p className="mt-5 flex max-w-full items-baseline justify-center gap-2">
        <span
          className={cn(
            'lw-balance whitespace-nowrap text-foreground',
            amountSizeClass(amount)
          )}
        >
          {amount}
        </span>
        <span className="shrink-0 text-xl font-medium text-muted-foreground">
          {t.sats}
        </span>
      </p>

      {description && (
        <p className="mt-3 max-w-xs text-balance text-[15px] leading-snug text-muted-foreground">
          “{description}”
        </p>
      )}

      {remainingMs !== null && (
        <p
          className={cn(
            'mt-4 inline-flex items-center gap-1.5 text-[13px] tabular-nums',
            urgent ? 'text-warning' : 'text-subtle'
          )}
          role="timer"
          aria-live="off"
        >
          <Clock className="size-3.5" aria-hidden />
          {t.expiresIn} {formatRemaining(remainingMs)}
        </p>
      )}
    </div>
  )
}
