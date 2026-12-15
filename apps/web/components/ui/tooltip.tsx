'use client'

import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'

import { cn } from '@/lib/utils'

const TooltipProvider = TooltipPrimitive.Provider

const Tooltip = TooltipPrimitive.Root

const TooltipTrigger = TooltipPrimitive.Trigger

// The kit's tooltip: Paper with Night text, the one light surface in the
// interface. No rim, no shadow; it fades in with a small pop in 140ms.
const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 8, ...props }, ref) => (
  <TooltipPrimitive.Content
    ref={ref}
    sideOffset={sideOffset}
    className={cn(
      'z-50 origin-(--radix-tooltip-content-transform-origin) rounded-[calc(9px*var(--lw-round))] bg-lw-paper px-2.5 py-1.5 text-[12.5px] font-medium leading-tight text-lw-night duration-140 ease-pop animate-in fade-in-0 zoom-in-94 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:ease-in data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1',
      className
    )}
    {...props}
  />
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
