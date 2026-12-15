import * as React from 'react'

import { cn } from '@/lib/utils'

// One field made of parts. The group is the glass box (`lw-field`: its rim,
// focus line and halo follow focus-within), so the input inside gives up its
// own surface; an invalid input lights the whole group.
const InputGroup = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      'lw-field flex items-center overflow-hidden rounded-xl has-[input[aria-invalid=true]]:shadow-[inset_0_0_0_1.5px_var(--lw-color-danger),0_0_0_4px_color-mix(in_srgb,var(--lw-color-danger)_18%,transparent)] [&_input]:min-w-0 [&_input]:flex-1 [&_input]:rounded-none [&_input]:bg-transparent! [&_input]:shadow-none!',
      className
    )}
    {...props}
  />
))
InputGroup.displayName = 'InputGroup'

const InputGroupPrefix = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      'flex items-center self-stretch pl-4 text-subtle [&>svg]:size-4',
      className
    )}
    {...props}
  />
))
InputGroupPrefix.displayName = 'InputGroupPrefix'

const InputGroupSuffix = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      'flex items-center self-stretch pr-4 text-subtle [&>svg]:size-4',
      className
    )}
    {...props}
  />
))
InputGroupSuffix.displayName = 'InputGroupSuffix'

interface InputGroupTextProps extends React.HTMLAttributes<HTMLDivElement> {
  position?: 'prefix' | 'suffix'
}

const InputGroupText = React.forwardRef<HTMLDivElement, InputGroupTextProps>(
  ({ className, position = 'prefix', ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'flex shrink-0 items-center self-stretch whitespace-nowrap bg-white/6 px-3.5 text-sm text-muted-foreground',
        position === 'prefix'
          ? 'border-r border-white/10'
          : 'border-l border-white/10',
        className
      )}
      {...props}
    />
  )
)
InputGroupText.displayName = 'InputGroupText'

export { InputGroup, InputGroupPrefix, InputGroupSuffix, InputGroupText }
