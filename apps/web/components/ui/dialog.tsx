'use client'

import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'

import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'

const Dialog = DialogPrimitive.Root

const DialogTrigger = DialogPrimitive.Trigger

const DialogPortal = DialogPrimitive.Portal

const DialogClose = DialogPrimitive.Close

/**
 * Gives focus back to whatever had it when a dialog opened. Radix does this for
 * a `DialogTrigger` only: a dialog opened from code left focus on `<body>`, and
 * a keyboard user lost their place. Shared with the alert dialog and the sheet:
 * render `opener` inside the content and pass it `onCloseAutoFocus`.
 */
export function useReturnFocus(onCloseAutoFocus?: (event: Event) => void) {
  const openersRef = React.useRef<(HTMLElement | null)[]>([])
  return {
    opener: <RememberOpener openersRef={openersRef} />,
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event)
      // The caller decided, or something else took focus since.
      if (event.defaultPrevented || document.activeElement !== document.body)
        return
      const target = openersRef.current.find(el => el?.isConnected)
      target?.focus()
      // Otherwise Radix goes on to its trigger, if there is one.
      if (target && document.activeElement === target) event.preventDefault()
    }
  }
}

// Mounts with the content. It reads the focused element while rendering, before
// an `autoFocus` field inside the dialog can take the focus.
function RememberOpener({
  openersRef
}: {
  openersRef: React.RefObject<(HTMLElement | null)[]>
}) {
  const [openers] = React.useState(() => {
    const focused = document.activeElement as HTMLElement | null
    if (!focused || focused === document.body) return []
    // A menu item goes away with its menu: fall back to the menu's button.
    const menuButtonId = focused
      .closest('[role="menu"]')
      ?.getAttribute('aria-labelledby')
    return [
      focused,
      menuButtonId ? document.getElementById(menuButtonId) : null
    ]
  })
  React.useLayoutEffect(() => {
    openersRef.current = openers
  }, [openersRef, openers])
  return null
}

// The kit's scrim: black 62% over a 6px blur, fading in and out in 200ms.
const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      'fixed inset-0 z-50 lw-scrim duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:ease-out data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:ease-in',
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

// The kit's dialog: 400px, 26px corners and padding on every breakpoint, the
// `lw-dialog` surface. `modal-pop` (globals.css) pops it in and out. Like a
// native <dialog> it never outgrows the viewport: it scrolls instead. One
// column that cannot grow past the dialog (`grid-cols-1`), so wide content
// wraps instead of pushing its siblings out of the box.
const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onCloseAutoFocus, ...props }, ref) => {
  const returnFocus = useReturnFocus(onCloseAutoFocus)
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'fixed left-[50%] top-[50%] z-50 grid max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] grid-cols-1 max-w-[400px] translate-x-[-50%] translate-y-[-50%] gap-5 overflow-y-auto rounded-[calc(26px*var(--lw-round))] p-[26px] text-foreground lw-dialog modal-pop',
          className
        )}
        {...props}
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
      >
        {returnFocus.opener}
        {children}
        {/* 34px to the eye, 44px to the finger. */}
        <DialogPrimitive.Close
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
            'absolute right-3.5 top-3.5 text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground'
          )}
        >
          <X />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  )
})
DialogContent.displayName = DialogPrimitive.Content.displayName

// Left aligned, clear of the close button. A centred header (`text-center`)
// keeps its full width so it stays on the dialog's axis.
const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      'flex flex-col space-y-2 text-left not-[.text-center]:pr-7',
      className
    )}
    {...props}
  />
)
DialogHeader.displayName = 'DialogHeader'

// Stacked with the main action on top on a phone, a right-aligned row above.
const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      'flex flex-col-reverse gap-2.5 sm:flex-row sm:justify-end sm:gap-0 sm:space-x-2.5',
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = 'DialogFooter'

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      'text-[19px] font-semibold leading-tight tracking-tight',
      className
    )}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn(
      'text-[14.5px] leading-normal text-muted-foreground',
      className
    )}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription
}
