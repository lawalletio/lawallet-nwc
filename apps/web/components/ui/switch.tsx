'use client'

import * as React from 'react'
import * as SwitchPrimitives from '@radix-ui/react-switch'

import { cn } from '@/lib/utils'

// The kit's 50×30 track. Only the thumb moves, by transform, on the pop
// curve. `after:` widens the hit area to 44px tall without moving layout.
const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      'peer group relative inline-flex h-[30px] w-[50px] shrink-0 cursor-pointer items-center rounded-pill bg-white/12 p-[3px] inset-ring inset-ring-white/12 transition-colors duration-200 after:absolute after:inset-x-0 after:-inset-y-[7px] hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40 data-[state=checked]:bg-primary data-[state=checked]:hover:brightness-112',
      className
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        'pointer-events-none block size-6 rounded-full bg-white shadow-[0_2px_4px_rgb(0_0_0/0.4)] transition-[translate,scale,background-color] duration-200 ease-pop group-active:scale-90 data-[state=checked]:translate-x-5 data-[state=checked]:bg-primary-foreground'
      )}
    />
  </SwitchPrimitives.Root>
))
Switch.displayName = SwitchPrimitives.Root.displayName

export { Switch }
