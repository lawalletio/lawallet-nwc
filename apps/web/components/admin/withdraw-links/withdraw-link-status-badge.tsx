import { CheckCircle2, Clock, Hourglass, Undo2, Zap } from 'lucide-react'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import type { WithdrawLinkData } from '@/lib/client/hooks/use-withdraw-links'

// Each status is a Badge variant plus an icon and a word, so the colour never
// carries the state alone. Pending stays still: a table may hold several, and
// a viewport runs one live loop at most.
const STATUS: Record<
  WithdrawLinkData['status'],
  { label: string; variant: BadgeProps['variant']; icon: typeof Zap }
> = {
  ACTIVE: { label: 'Live', variant: 'tone', icon: Zap },
  PENDING: { label: 'Paying', variant: 'warning', icon: Hourglass },
  PAID: { label: 'Claimed', variant: 'success', icon: CheckCircle2 },
  EXPIRED: { label: 'Expired', variant: 'secondary', icon: Clock },
  REVOKED: { label: 'Reclaimed', variant: 'outline', icon: Undo2 }
}

export function WithdrawLinkStatusBadge({
  status,
  className
}: {
  status: WithdrawLinkData['status']
  className?: string
}) {
  const { label, variant, icon: Icon } = STATUS[status]
  return (
    <Badge variant={variant} className={className}>
      <Icon className="size-3" aria-hidden />
      {label}
    </Badge>
  )
}
