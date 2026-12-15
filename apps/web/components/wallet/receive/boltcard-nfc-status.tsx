'use client'

import { useEffect, useState } from 'react'
import { AlertTriangle, Nfc } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import type { BoltcardNfcPhase } from '@/lib/client/hooks/use-boltcard-nfc'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'

const CONFIRM_SLOW_MS = 20_000

/**
 * Celebration shown once the BoltCard callback accepts the invoice on screen.
 * Settlement still arrives through the existing NWC watcher, which then opens
 * the receive summary.
 */
export function BoltcardAccepted({ amountSats }: { amountSats: number }) {
  const t = useT()
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), CONFIRM_SLOW_MS)
    return () => clearTimeout(timer)
  }, [])

  // Pop, check and two rings finish inside the hold before the summary opens
  // (BOLTCARD_SUCCESS_HOLD_MS): a payment's moment, about a second.
  return (
    <div
      className="flex w-full flex-col items-center py-4 text-center"
      role="status"
      aria-live="polite"
    >
      <div className="animate-success-pop relative grid size-24 place-items-center">
        <span className="absolute inset-0 animate-ring-once [animation-delay:150ms] rounded-full border-2 border-success/60" />
        <span className="absolute inset-0 animate-ring-once [animation-delay:400ms] rounded-full border-2 border-success/60" />
        <span className="relative grid size-20 place-items-center rounded-full bg-background text-success ring-1 ring-inset ring-success/40 before:absolute before:inset-0 before:rounded-full before:bg-success/14">
          <svg
            viewBox="0 0 52 52"
            className="relative size-10"
            fill="none"
            aria-hidden
          >
            <path
              d="M14 27 L23 36 L39 18"
              stroke="currentColor"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="animate-[draw-check_400ms_var(--lw-ease-out)_300ms_forwards] [stroke-dasharray:48] [stroke-dashoffset:48]"
            />
          </svg>
        </span>
      </div>

      <p className="mt-5 text-lg font-semibold text-foreground">
        {t.receive.nfc.cardAccepted}
      </p>
      <p className="mt-1 text-[15px] tabular-nums text-muted-foreground">
        {t.common.sats(amountSats.toLocaleString())}
      </p>
      <p className="mt-3 max-w-xs text-[13px] text-subtle">
        {slow ? t.receive.nfc.slowConfirm : t.receive.nfc.confirming}
      </p>
    </div>
  )
}

export function BoltcardNfcStatus({
  phase,
  detail,
  onEnable,
  onRetry
}: {
  phase: BoltcardNfcPhase
  detail: Error | null
  onEnable: () => void
  onRetry: () => void
}) {
  const t = useT()
  if (phase === 'checking' || phase === 'accepted') return null

  if (phase === 'unsupported') {
    return (
      <p
        className="flex items-center justify-center gap-2 text-center text-xs text-subtle"
        role="status"
      >
        <Nfc className="size-3.5 shrink-0" aria-hidden />
        {t.receive.nfc.unsupported}
      </p>
    )
  }

  if (phase === 'needs-permission') {
    return (
      <div className="flex flex-col items-center gap-3" role="status">
        <p className="max-w-xs text-center text-[13px] text-muted-foreground">
          {t.receive.nfc.needsPermission}
        </p>
        <Button type="button" variant="secondary" onClick={onEnable}>
          <Nfc aria-hidden />
          {t.receive.nfc.allow}
        </Button>
      </div>
    )
  }

  if (phase === 'scanning') {
    return (
      <div
        className="flex flex-col items-center gap-3"
        role="status"
        aria-live="polite"
      >
        <div className="relative flex size-12 items-center justify-center">
          <span className="absolute inset-0 animate-ring-expand rounded-full bg-primary/20" />
          <span className="lw-tint relative flex size-12 items-center justify-center rounded-full text-tone-light">
            <Nfc className="size-5" aria-hidden />
          </span>
        </div>
        <p className="text-center text-[13px] text-muted-foreground">
          {t.receive.nfc.scanning}
        </p>
      </div>
    )
  }

  if (phase === 'charging') {
    return (
      <div
        className="flex items-center justify-center gap-2 text-[15px] font-medium text-foreground"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <Spinner size={16} className="text-tone-light" />
        {t.receive.nfc.charging}
      </div>
    )
  }

  const blocked = phase === 'denied'
  return (
    <div className="flex flex-col items-center gap-3" role="alert">
      <p className="flex max-w-xs items-start justify-center gap-2 text-center text-[13px] text-danger">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>
          {detail
            ? errorText(t, detail, t.receive.nfc.failed)
            : blocked
              ? t.receive.nfc.blocked
              : t.receive.nfc.failed}
        </span>
      </p>
      <Button type="button" variant="secondary" onClick={onRetry}>
        {t.receive.nfc.tryAgain}
      </Button>
    </div>
  )
}
