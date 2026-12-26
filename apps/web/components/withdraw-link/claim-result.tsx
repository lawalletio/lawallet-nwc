'use client'

import Link from 'next/link'
import { Ban, CircleAlert, Clock, SearchX, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Confetti, SuccessBadge } from '@/components/shared/success-burst'
import { riseDelay } from '@/components/wallet/onboarding/auth-screen'
import { useT } from '@/lib/client/i18n'

/** Sats landed: the shared success mark, then the words rise in, 80ms apart. */
export function ClaimSuccess({
  amountSats,
  showWallet
}: {
  amountSats: number
  showWallet: boolean
}) {
  const t = useT().withdrawLink
  return (
    // pt: room for the badge's ring as it leaves the disc.
    <div className="flex flex-col items-center pt-8 text-center">
      <SuccessBadge />
      <h1
        className="lw-headline animate-rise text-balance"
        style={riseDelay(1)}
      >
        {t.paid.title}
      </h1>
      <p
        className="animate-rise mt-3 max-w-xs text-pretty text-base text-muted-foreground"
        style={riseDelay(2)}
      >
        {t.paid.body(amountSats.toLocaleString())}
      </p>
      {showWallet && (
        <Button
          asChild
          size="lg"
          className="animate-rise mt-8 w-full max-w-xs"
          style={riseDelay(3)}
        >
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

/** A claim is routing: the panel that replaces the methods, one spinner. */
export function ClaimPending() {
  const t = useT().withdrawLink
  return (
    <div className="lw-card flex flex-col items-center gap-4 rounded-3xl p-6 text-center">
      <span className="lw-tint grid size-14 place-items-center rounded-full text-tone-light">
        <Spinner size={24} aria-hidden />
      </span>
      <div className="space-y-1.5" role="status">
        <p className="text-[17px] font-semibold text-foreground">
          {t.pending.title}
        </p>
        <p className="text-pretty text-[15px] leading-snug text-muted-foreground">
          {t.pending.body}
        </p>
      </div>
    </div>
  )
}

// The mark of each end state. Only the clock carries a state colour (the
// warning), and it always sits next to the words that name it.
const TERMINAL = {
  claimed: { Icon: Ban, tint: 'text-muted-foreground' },
  justClaimed: { Icon: Ban, tint: 'text-muted-foreground' },
  expired: { Icon: Clock, tint: 'text-warning' },
  revoked: { Icon: Undo2, tint: 'text-muted-foreground' },
  notFound: { Icon: SearchX, tint: 'text-muted-foreground' }
} as const

const FAILED = { Icon: CircleAlert, tint: 'text-danger' }

/** An end state, the activation page's way: a mark, a headline, one line. */
export function ClaimTerminal({
  kind,
  onRetry
}: {
  kind: keyof typeof TERMINAL | 'failed'
  onRetry?: () => void
}) {
  const t = useT().withdrawLink
  const { Icon, tint } = kind === 'failed' ? FAILED : TERMINAL[kind]
  const copy = kind === 'failed' ? { title: t.loadFailed, body: null } : t[kind]
  return (
    <div className="stagger-rise flex flex-col items-center text-center">
      <span className="grid size-16 place-items-center rounded-full bg-white/8 inset-ring inset-ring-white/12">
        <Icon className={`size-7 ${tint}`} aria-hidden />
      </span>
      <h1 className="mt-6 text-balance text-[28px] font-extrabold leading-[1.1] tracking-tight text-foreground">
        {copy.title}
      </h1>
      {copy.body && (
        <p className="mt-3 max-w-xs text-pretty text-base text-muted-foreground">
          {copy.body}
        </p>
      )}
      {onRetry && (
        <Button variant="secondary" className="mt-8" onClick={onRetry}>
          {t.retry}
        </Button>
      )}
    </div>
  )
}
