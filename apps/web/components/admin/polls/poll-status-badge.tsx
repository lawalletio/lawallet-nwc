import { Badge, type BadgeProps } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { AdminPoll } from './poll-form-dialog'

// The word carries the state; the colour only repeats it. No pulse: a list
// shows many of these at once, and a page gets one looping animation.
const STYLES: Record<
  AdminPoll['status'],
  { label: string; variant: BadgeProps['variant']; dot: string }
> = {
  OPEN: { label: 'Open', variant: 'success', dot: 'bg-current' },
  DRAFT: { label: 'Draft', variant: 'outline', dot: 'bg-white/50' },
  CLOSED: { label: 'Closed', variant: 'secondary', dot: 'bg-white/50' }
}

export function PollStatusBadge({
  status,
  className
}: {
  status: AdminPoll['status']
  className?: string
}) {
  const style = STYLES[status]
  return (
    <Badge variant={style.variant} className={className}>
      <span aria-hidden className={cn('size-1.5 rounded-full', style.dot)} />
      {style.label}
    </Badge>
  )
}
