'use client'

import { Clock, Zap } from 'lucide-react'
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

/** Amount, the sender's note and (while claimable) a live countdown. */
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

  return (
    <div
      className={cn(
        'flex flex-col items-center gap-3 text-center transition-opacity duration-500',
        dimmed && 'opacity-60'
      )}
    >
      <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
        <Zap className="size-3.5 fill-current" aria-hidden />
        {t.eyebrow}
      </span>

      <p className="flex items-baseline gap-2 tabular-nums">
        <span className="text-6xl font-semibold leading-none tracking-tight text-foreground">
          {amountSats.toLocaleString()}
        </span>
        <span className="text-xl text-muted-foreground">{t.sats}</span>
      </p>

      {description && (
        <p className="max-w-xs text-balance text-sm text-muted-foreground">
          “{description}”
        </p>
      )}

      {remainingMs !== null && (
        <p
          className={cn(
            'inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground transition-colors',
            urgent && 'text-amber-500'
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
