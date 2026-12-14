'use client'

import Link from 'next/link'
import { Ban, Clock, Loader2, SearchX, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Confetti, SuccessBadge } from '@/components/shared/success-burst'
import { useAuth } from '@/components/admin/auth-context'
import { useT } from '@/lib/client/i18n'

export function ClaimSuccess({ amountSats }: { amountSats: number }) {
  const t = useT().withdrawLink
  const { status } = useAuth()
  return (
    // pt: room for the badge's expanding rings inside AutoHeight's clip.
    <div className="flex flex-col items-center pt-8 text-center">
      <SuccessBadge />
      <h1 className="animate-fade-in text-2xl font-semibold">{t.paid.title}</h1>
      <p className="animate-fade-in mt-2 max-w-xs text-sm text-muted-foreground">
        {t.paid.body(amountSats.toLocaleString())}
      </p>
      {status === 'authenticated' && (
        <Button asChild className="mt-8 h-12 w-full max-w-xs">
          <Link href="/wallet">{t.paid.openWallet}</Link>
        </Button>
      )}
    </div>
  )
}

/** Full-page confetti, mounted once per celebration. */
export function ClaimConfetti() {
  return (
    <div className="pointer-events-none fixed inset-0 z-50">
      <Confetti count={48} />
    </div>
  )
}

export function ClaimPending() {
  const t = useT().withdrawLink
  return (
    <div className="flex flex-col items-center gap-4 rounded-2xl border bg-card/50 p-6 text-center">
      <span className="relative grid size-14 place-items-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-primary/20 motion-reduce:hidden" />
        <Loader2 className="size-7 animate-spin text-primary" aria-hidden />
      </span>
      <div className="space-y-1" role="status">
        <p className="font-medium">{t.pending.title}</p>
        <p className="text-sm text-muted-foreground">{t.pending.body}</p>
      </div>
    </div>
  )
}

const TERMINAL = {
  claimed: Ban,
  expired: Clock,
  revoked: Undo2,
  notFound: SearchX
} as const

export function ClaimTerminal({
  kind,
  onRetry
}: {
  kind: keyof typeof TERMINAL | 'failed'
  onRetry?: () => void
}) {
  const t = useT().withdrawLink
  const Icon = kind === 'failed' ? SearchX : TERMINAL[kind]
  const copy = kind === 'failed' ? { title: t.loadFailed, body: null } : t[kind]
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <span className="grid size-16 place-items-center rounded-full border bg-muted/50">
        <Icon className="size-7 text-muted-foreground" aria-hidden />
      </span>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold">{copy.title}</h1>
        {copy.body && (
          <p className="max-w-xs text-sm text-muted-foreground">{copy.body}</p>
        )}
      </div>
      {onRetry && (
        <Button variant="secondary" onClick={onRetry}>
          {t.retry}
        </Button>
      )}
    </div>
  )
}
