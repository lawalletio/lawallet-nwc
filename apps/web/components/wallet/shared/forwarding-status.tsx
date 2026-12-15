'use client'

import { AlertTriangle, CheckCircle2 } from 'lucide-react'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { humanizeStatus } from '@/lib/client/format'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

type Tone = 'positive' | 'negative' | 'pending' | 'neutral'

/**
 * One classification for every forwarding-related status the wallet surfaces:
 * receipts, legs, attempts, invoices and notification deliveries. Keeping it in
 * one place is what stops the same status rendering green in one tab and grey
 * in the next.
 */
const TONES: Record<string, Tone> = {
  COMPLETED: 'positive',
  SUCCEEDED: 'positive',
  PAID: 'positive',
  SETTLED: 'positive',
  RETAINED: 'positive',
  BLOCKED: 'negative',
  REJECTED: 'negative',
  EXPIRED: 'negative',
  FAILED: 'negative',
  RECEIVED: 'pending',
  FORWARDING: 'pending',
  // Synthetic: the payment landed but its forwarding receipt has not been
  // captured yet. Without it such a payment reads as an ordinary settled
  // receive, which is a claim we cannot make yet.
  AWAITING_FORWARDING: 'pending',
  PARTIAL: 'pending',
  PENDING: 'pending',
  READY: 'pending',
  UNKNOWN: 'pending'
}

// A state colour always comes with its word (the status) and, for the two
// outcomes, an icon.
const BADGE_VARIANT: Record<Tone, BadgeProps['variant']> = {
  positive: 'success',
  negative: 'destructive',
  pending: 'secondary',
  neutral: 'secondary'
}

export function forwardingStatusTone(status: string): Tone {
  return TONES[status.toUpperCase()] ?? 'neutral'
}

export function ForwardingStatusBadge({
  status,
  className
}: {
  status: string
  className?: string
}) {
  const t = useT()
  const tone = forwardingStatusTone(status)
  const statuses: Record<string, string | undefined> =
    t.shared.forwarding.statuses
  return (
    <Badge
      variant={BADGE_VARIANT[tone]}
      className={cn('shrink-0 [&_svg]:size-3', className)}
    >
      {tone === 'positive' ? <CheckCircle2 data-icon="inline-start" /> : null}
      {tone === 'negative' ? <AlertTriangle data-icon="inline-start" /> : null}
      {statuses[status.toUpperCase()] ?? humanizeStatus(status)}
    </Badge>
  )
}

export function ForwardingStatusIcon({
  status,
  size = 10,
  busyLabel
}: {
  status: string
  size?: 8 | 10
  busyLabel?: string
}) {
  const t = useT()
  const tone = forwardingStatusTone(status)
  const busy = tone === 'pending'
  return (
    <span
      role={busy ? 'status' : undefined}
      aria-label={busy ? (busyLabel ?? t.shared.forwarding.busy) : undefined}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full',
        size === 8 ? 'size-8' : 'size-10',
        tone === 'positive' && 'bg-success/14 text-success',
        tone === 'negative' && 'bg-danger/14 text-danger',
        (tone === 'pending' || tone === 'neutral') &&
          'bg-warning/14 text-warning'
      )}
    >
      {tone === 'positive' ? (
        <CheckCircle2 className={size === 8 ? 'size-4' : 'size-5'} />
      ) : tone === 'negative' ? (
        <AlertTriangle className={size === 8 ? 'size-4' : 'size-5'} />
      ) : (
        <Spinner
          size={size === 8 ? 16 : 24}
          className="text-warning"
          aria-hidden="true"
        />
      )}
    </span>
  )
}
