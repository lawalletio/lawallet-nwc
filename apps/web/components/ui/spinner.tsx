import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { Loader2 } from 'lucide-react'

import { cn } from '@/lib/utils'

const spinnerVariants = cva('animate-spin', {
  variants: {
    size: {
      12: 'size-3',
      16: 'size-4',
      24: 'size-6',
      32: 'size-8'
    },
    // currentColor by default, so a spinner takes the colour of the label it
    // replaces (the on-tone white of a primary button, a muted caption…).
    // The named colours are the brand's state colours and the page's tone.
    color: {
      default: '',
      red: 'text-danger',
      green: 'text-success',
      blue: 'text-tone-light',
      yellow: 'text-warning'
    }
  },
  defaultVariants: {
    size: 24,
    color: 'default'
  }
})

export interface SpinnerProps
  extends
    Omit<React.SVGAttributes<SVGSVGElement>, 'color'>,
    VariantProps<typeof spinnerVariants> {}

const Spinner = React.forwardRef<SVGSVGElement, SpinnerProps>(
  ({ className, size, color, ...props }, ref) => {
    return (
      <Loader2
        ref={ref}
        className={cn(spinnerVariants({ size, color }), className)}
        {...props}
      />
    )
  }
)
Spinner.displayName = 'Spinner'

export { Spinner, spinnerVariants }
