import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

// The kit's alert: the state colour as light across the panel (20% → 4%), a
// 1px rim at 40%, and the icon in that colour. The words stay white so the
// colour never carries the message alone: give every alert an icon.
const alertVariants = cva(
  'relative w-full rounded-xl border bg-linear-135 to-70% px-4 py-3.5 text-foreground [&>svg~*]:pl-7 [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4',
  {
    variants: {
      variant: {
        default:
          'border-primary/40 from-primary/20 to-primary/4 [&>svg]:text-tone-light',
        destructive:
          'border-danger/40 from-danger/20 to-danger/4 [&>svg]:text-danger',
        warning:
          'border-warning/40 from-warning/20 to-warning/4 [&>svg]:text-warning',
        success:
          'border-success/40 from-success/20 to-success/4 [&>svg]:text-success'
      }
    },
    defaultVariants: {
      variant: 'default'
    }
  }
)

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div
    ref={ref}
    role="alert"
    className={cn(alertVariants({ variant }), className)}
    {...props}
  />
))
Alert.displayName = 'Alert'

const AlertTitle = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLHeadingElement>
>(({ className, ...props }, ref) => (
  <h5
    ref={ref}
    className={cn('mb-1 text-sm font-semibold leading-snug', className)}
    {...props}
  />
))
AlertTitle.displayName = 'AlertTitle'

const AlertDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      'text-sm text-muted-foreground [&_p]:leading-relaxed',
      className
    )}
    {...props}
  />
))
AlertDescription.displayName = 'AlertDescription'

export { Alert, AlertTitle, AlertDescription }
