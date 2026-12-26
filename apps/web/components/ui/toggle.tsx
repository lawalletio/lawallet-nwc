'use client'

import * as React from 'react'
import * as TogglePrimitive from '@radix-ui/react-toggle'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

// The kit's toggle: quiet text until pressed, then the page's tone at 24%
// with a 50% rim. `outline` is the standalone toggle, with its own rim.
const toggleVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-md text-[13px] font-semibold text-muted-foreground transition-[scale,background-color,color] hover:bg-white/7 hover:text-foreground active:scale-[0.93] active:duration-80 disabled:pointer-events-none disabled:opacity-40 data-[state=on]:bg-primary/24 data-[state=on]:text-foreground data-[state=on]:inset-ring data-[state=on]:inset-ring-primary/50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        outline: 'inset-ring inset-ring-white/10'
      },
      size: {
        default: 'h-10 min-w-10 px-3.5',
        sm: 'h-[34px] min-w-[34px] px-3',
        lg: 'h-11 min-w-11 px-5'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

const Toggle = React.forwardRef<
  React.ElementRef<typeof TogglePrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof TogglePrimitive.Root> &
    VariantProps<typeof toggleVariants>
>(({ className, variant, size, ...props }, ref) => (
  <TogglePrimitive.Root
    ref={ref}
    className={cn(toggleVariants({ variant, size, className }))}
    {...props}
  />
))

Toggle.displayName = TogglePrimitive.Root.displayName

export { Toggle, toggleVariants }
