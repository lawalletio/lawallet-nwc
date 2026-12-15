import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

// The kit's 24px pill. A state colour never stands alone: pair the badge
// with an icon, a sign or a word.
const badgeVariants = cva(
  'inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-pill px-2.5 text-xs font-semibold',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground',
        secondary:
          'bg-white/8 text-foreground/90 inset-ring inset-ring-white/12',
        outline: 'text-foreground inset-ring inset-ring-input',
        tone: 'bg-primary/16 text-tone-light inset-ring inset-ring-primary/45',
        success: 'bg-success/14 text-success inset-ring inset-ring-success/40',
        warning: 'bg-warning/14 text-warning inset-ring inset-ring-warning/40',
        destructive: 'bg-danger/14 text-danger inset-ring inset-ring-danger/40'
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

export interface BadgeProps
  extends
    React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

// A span, not a div: badges are routinely rendered inside <button>, whose
// content model is phrasing content only.
function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

export { Badge, badgeVariants }
