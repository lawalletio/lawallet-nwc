import { CheckCircle2, Clock, Loader2, Undo2, Zap } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { WithdrawLinkData } from '@/lib/client/hooks/use-withdraw-links'

const STATUS: Record<
  WithdrawLinkData['status'],
  { label: string; className: string; icon: typeof Zap }
> = {
  ACTIVE: {
    label: 'Live',
    className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500',
    icon: Zap
  },
  PENDING: {
    label: 'Paying',
    className: 'border-amber-500/30 bg-amber-500/10 text-amber-500',
    icon: Loader2
  },
  PAID: {
    label: 'Claimed',
    className: 'border-sky-500/30 bg-sky-500/10 text-sky-500',
    icon: CheckCircle2
  },
  EXPIRED: {
    label: 'Expired',
    className: 'border-border bg-muted text-muted-foreground',
    icon: Clock
  },
  REVOKED: {
    label: 'Reclaimed',
    className: 'border-border bg-muted text-muted-foreground',
    icon: Undo2
  }
}

export function WithdrawLinkStatusBadge({
  status,
  className
}: {
  status: WithdrawLinkData['status']
  className?: string
}) {
  const { label, className: tone, icon: Icon } = STATUS[status]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors',
        tone,
        className
      )}
    >
      <Icon
        className={cn('size-3', status === 'PENDING' && 'animate-spin')}
        aria-hidden
      />
      {label}
    </span>
  )
}
