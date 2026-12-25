'use client'

import React, { useEffect, useState } from 'react'
import { Hourglass, Skull } from 'lucide-react'
import { cn } from '@/lib/utils'

const HOUR_MS = 3_600_000
// LNCurl debits 1 sat every 4 hours (measured against the provider).
const CHARGE_INTERVAL_MS = 4 * HOUR_MS

/**
 * Realtime "time to destruction" countdown for a disposable LNCurl wallet.
 *
 * LNCurl charges 1 sat every 4 hours, so a wallet holding `balanceSats` survives
 * roughly `balanceSats × 4` hours. We fix the destruction target whenever the
 * live balance changes, then tick a 1-second clock down to it — so the seconds visibly move
 * even though the underlying balance only refreshes on a poll.
 */
export function LncurlCountdown({
  balanceSats
}: {
  balanceSats: number | null
}) {
  // Destruction timestamp — pinned when the balance changes (not every tick,
  // or it would never count down).
  const [target, setTarget] = useState<number | null>(null)
  // `null` until mounted so SSR and the first client render agree (no Date.now
  // during render → no hydration mismatch).
  const [now, setNow] = useState<number | null>(null)

  useEffect(() => {
    if (balanceSats == null) {
      setTarget(null)
      return
    }
    setTarget(Date.now() + balanceSats * CHARGE_INTERVAL_MS)
  }, [balanceSats])

  useEffect(() => {
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  if (balanceSats == null || target == null || now == null) {
    return <CountdownShell parts={null} dying={false} />
  }

  // Only wallets that still exist get here, so an empty one is waiting for its
  // first deposit (or its last charge), not gone.
  if (balanceSats <= 0) {
    return <CountdownShell parts={null} dying={false} urgent empty />
  }

  const remainingMs = Math.max(0, target - now)
  if (remainingMs <= 0) {
    return <CountdownShell parts={null} dying />
  }

  const totalSeconds = Math.floor(remainingMs / 1000)
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  // "Urgent" once under an hour of runway — flip the accent to destructive.
  const urgent = remainingMs < HOUR_MS

  return (
    <CountdownShell
      dying={false}
      urgent={urgent}
      parts={[
        { label: 'days', value: days },
        { label: 'hrs', value: hours },
        { label: 'min', value: minutes },
        { label: 'sec', value: seconds }
      ]}
    />
  )
}

function CountdownShell({
  parts,
  dying,
  urgent = false,
  empty = false
}: {
  parts: { label: string; value: number }[] | null
  dying: boolean
  urgent?: boolean
  empty?: boolean
}) {
  return (
    <div
      className={cn(
        'lw-tint flex flex-col gap-3 rounded-2xl p-4',
        dying || urgent ? 'lw-tint-danger' : 'lw-tint-warning'
      )}
    >
      <div
        className={cn(
          'flex items-center gap-2 text-sm font-semibold',
          dying || urgent ? 'text-danger' : 'text-warning'
        )}
      >
        {dying ? (
          <Skull className="size-4" aria-hidden />
        ) : (
          <Hourglass className="size-4" aria-hidden />
        )}
        {dying
          ? 'Out of sats — destroyed'
          : empty
            ? 'Empty — top it up to keep it'
            : 'Self-destructs in'}
      </div>
      {parts && (
        <div className="grid grid-cols-4 gap-2">
          {parts.map(p => (
            <div
              key={p.label}
              className="flex flex-col items-center gap-1.5 rounded-lg bg-white/5 py-3"
            >
              <span className="lw-balance text-2xl">
                {String(p.value).padStart(2, '0')}
              </span>
              <span className="lw-label text-[10px] text-subtle">
                {p.label}
              </span>
            </div>
          ))}
        </div>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        Costs 1 sat every 4 hours. Top up or move funds out before it hits 0 —
        it can&apos;t be recovered once destroyed.
      </p>
    </div>
  )
}
