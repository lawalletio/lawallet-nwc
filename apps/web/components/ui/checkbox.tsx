'use client'

import * as React from 'react'
import * as CheckboxPrimitive from '@radix-ui/react-checkbox'
import { Check } from 'lucide-react'

import { cn } from '@/lib/utils'

// The kit's 22px box: glass until checked, then the page's tone with the
// check drawn in. `after:` widens the hit area to 44px without moving layout.
const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    className={cn(
      'peer relative grid size-[22px] shrink-0 place-items-center rounded-sm bg-white/5 text-primary-foreground inset-ring-[1.5px] inset-ring-white/28 transition-[scale,background-color] after:absolute after:-inset-[11px] hover:inset-ring-[1.5px] hover:inset-ring-tone-light active:scale-[0.88] active:duration-80 disabled:cursor-not-allowed disabled:opacity-40 data-[state=checked]:bg-primary data-[state=indeterminate]:bg-primary data-[state=checked]:inset-ring-[1.5px] data-[state=checked]:inset-ring-primary data-[state=indeterminate]:inset-ring-[1.5px] data-[state=indeterminate]:inset-ring-primary',
      className
    )}
    {...props}
  >
    <CheckboxPrimitive.Indicator className="grid place-items-center text-current">
      <Check
        strokeWidth={3.2}
        className="size-3.5 [&_path]:animate-[draw-check_var(--lw-duration-fast)_var(--lw-ease-out)_forwards] [&_path]:[stroke-dasharray:24] [&_path]:[stroke-dashoffset:24]"
      />
    </CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>
))
Checkbox.displayName = CheckboxPrimitive.Root.displayName

export { Checkbox }
