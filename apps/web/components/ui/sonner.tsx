'use client'

import { Check, Info, TriangleAlert, X } from 'lucide-react'
import { Toaster as Sonner } from 'sonner'

import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type ToasterProps = React.ComponentProps<typeof Sonner>

// The kit's toast: it drops in from the top centre on the pop curve and
// leaves after 3s. A `lw-float` card (17px corners) as wide as what it says,
// with a 32px disc tinted by its state, a 14.5px title and a 12.5px line
// under it. Several at once sit in a column, 10px apart.
//
// Sonner ships its own stylesheet outside any cascade layer, so it beats a
// plain utility. Toasts are therefore `unstyled` (its skin is dropped, its
// positioning and stacking stay) and the few rules that remain are answered
// with `!`: the transition (sonner also animates height and box-shadow), the
// focus ring, the description colour, the close button's skin.

// Clear of the notch when installed; 18px from the top otherwise.
const TOP_OFFSET = 'max(18px, calc(env(safe-area-inset-top) + 8px))'

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="dark"
      className="toaster group"
      position="top-center"
      duration={3000}
      gap={10}
      expand
      closeButton
      offset={{ top: TOP_OFFSET }}
      // On phones, a toast a caller pins to the bottom is lifted above the
      // fixed bottom tab bar (h-14 = 3.5rem) plus the safe-area inset and a
      // small gap, so it doesn't overlap it.
      mobileOffset={{
        top: TOP_OFFSET,
        bottom: 'calc(3.5rem + env(safe-area-inset-bottom) + 1rem)'
      }}
      icons={{
        success: <Check />,
        error: <X />,
        warning: <TriangleAlert />,
        info: <Info />
      }}
      toastOptions={{
        unstyled: true,
        closeButtonAriaLabel: 'Dismiss toast',
        classNames: {
          toast: cn(
            'group/toast flex items-center gap-3 rounded-[calc(17px*var(--lw-round))] px-[18px] py-[11px] font-sans text-foreground lw-float! has-[>[data-icon]]:pl-[11px]',
            // Sonner spans a toast across the screen up to 600px wide; past
            // that it hugs what it says, centred.
            'w-(--width) min-[601px]:left-1/2 min-[601px]:w-max min-[601px]:max-w-(--width) min-[601px]:-translate-x-1/2',
            // Opacity and transform only, on the pop curve; out faster. The
            // finger drives a swipe directly.
            'transition-[transform,translate,scale,rotate,opacity]! duration-300 ease-pop data-[removed=true]:duration-200 data-[removed=true]:ease-in data-[swiping=true]:transition-none!',
            // A toast waiting behind the front one shows its edge, not its text.
            'data-[expanded=false]:data-[front=false]:*:opacity-0',
            'focus-visible:outline-2! focus-visible:outline-offset-2! focus-visible:outline-tone-light!'
          ),
          // The state tints the icon disc; without one the disc is glass.
          success: '[--toast-tint:var(--lw-color-success)]',
          error: '[--toast-tint:var(--lw-color-danger)]',
          warning: '[--toast-tint:var(--lw-color-warning)]',
          info: '[--toast-tint:var(--lw-tone-light)]',
          icon: 'relative grid size-8 shrink-0 place-items-center rounded-full bg-[color-mix(in_srgb,var(--toast-tint,var(--lw-color-white))_15%,transparent)] text-[color:var(--toast-tint,var(--lw-color-white))] [&_svg]:size-[15px]',
          content: 'flex min-w-0 flex-1 flex-col gap-0.5',
          title: 'text-[14.5px] font-semibold leading-tight',
          description: 'text-[12.5px] leading-snug text-muted-foreground!',
          // Out of the way until the toast is pointed at or reached by
          // keyboard; always there on touch. 24px to the eye, 44px to the
          // finger.
          closeButton:
            'absolute -right-2 -top-2 grid size-6 place-items-center rounded-full text-muted-foreground! lw-float! before:absolute before:-inset-2.5 hover:text-foreground! focus-visible:opacity-100 group-hover/toast:opacity-100 [@media(hover:hover)]:opacity-0 [&_svg]:size-3',
          actionButton: cn(
            buttonVariants({ variant: 'secondary', size: 'sm' }),
            'shrink-0'
          ),
          cancelButton: cn(
            buttonVariants({ variant: 'ghost', size: 'sm' }),
            'shrink-0 text-muted-foreground'
          )
        }
      }}
      {...props}
    />
  )
}

export { Toaster }
