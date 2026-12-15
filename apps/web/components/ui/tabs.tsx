'use client'

import * as React from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'

import { cn } from '@/lib/utils'

const Tabs = TabsPrimitive.Root

// The kit's tabs: an underlined list. The active tab is white over an ink
// bar in the page's tone; each trigger owns its bar, which scales in.
const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      'inline-flex items-center gap-1 border-b border-white/10 text-muted-foreground',
      className
    )}
    {...props}
  />
))
TabsList.displayName = TabsPrimitive.List.displayName

const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, onMouseDown, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    // Radix focuses the tab on mousedown with a plain focus(), which Chromium
    // paints as keyboard focus (the outline after every click). Focus it
    // first without the ring; Radix's call is then a no-op. Arrow keys and
    // Tab still show the outline.
    onMouseDown={event => {
      onMouseDown?.(event)
      if (!event.defaultPrevented && event.button === 0 && !event.ctrlKey)
        event.currentTarget.focus({ preventScroll: true, focusVisible: false })
    }}
    className={cn(
      'relative inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-t-md px-3.5 text-sm font-semibold transition-colors after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:scale-x-0 after:rounded-pill after:bg-primary after:opacity-0 after:transition-[scale,opacity] after:duration-300 after:ease-pop hover:bg-white/5 hover:text-foreground focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40 data-[state=active]:text-foreground data-[state=active]:after:scale-x-100 data-[state=active]:after:opacity-100',
      className
    )}
    {...props}
  />
))
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn('mt-4 data-[state=active]:animate-fade', className)}
    {...props}
  />
))
TabsContent.displayName = TabsPrimitive.Content.displayName

export { Tabs, TabsList, TabsTrigger, TabsContent }
