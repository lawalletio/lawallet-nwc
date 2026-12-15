'use client'

import * as React from 'react'
import * as AvatarPrimitive from '@radix-ui/react-avatar'

import { cn } from '@/lib/utils'
import { LowPolyAvatar } from '@/components/ui/low-poly-avatar'

const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    data-slot="avatar"
    className={cn(
      // Stacked (inside `data-slot="avatar-group"`), each circle is cut out
      // of the next with a 2.5px ring in Night.
      'relative flex size-10 shrink-0 overflow-hidden rounded-full in-data-[slot=avatar-group]:ring-[2.5px] in-data-[slot=avatar-group]:ring-background',
      className
    )}
    {...props}
  />
))
Avatar.displayName = AvatarPrimitive.Root.displayName

const AvatarImage = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Image>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Image
    ref={ref}
    className={cn('aspect-square size-full object-cover', className)}
    {...props}
  />
))
AvatarImage.displayName = AvatarPrimitive.Image.displayName

const AvatarFallback = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Fallback>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>
>(({ className, children, ...props }, ref) => {
  // No picture → the same low-poly person placeholder everywhere. Callers'
  // monogram children are ignored: they're derived differently per screen,
  // so tinting by them gave one user different colors on different pages.
  void children
  return (
    <AvatarPrimitive.Fallback
      ref={ref}
      className={cn(
        'flex size-full select-none items-center justify-center overflow-hidden rounded-full bg-white/8',
        className
      )}
      {...props}
    >
      <LowPolyAvatar />
    </AvatarPrimitive.Fallback>
  )
})
AvatarFallback.displayName = AvatarPrimitive.Fallback.displayName

export { Avatar, AvatarImage, AvatarFallback }
