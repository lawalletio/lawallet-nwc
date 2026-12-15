import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

// The brand's buttons (DESIGN.md → Components) under shadcn's variant names:
// default = primary, the page's tone · secondary = glass · outline = a quiet
// rim · ghost = text · destructive = danger. `theme` is the same primary
// fill, for call sites that ask for the community colour by name.
// One primary action per viewport.
const PRIMARY = 'lw-fill hover:brightness-112 active:brightness-82'

const buttonVariants = cva(
  'inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-pill font-semibold transition-[scale,filter,background-color,color,opacity] duration-140 ease-ui active:scale-[0.96] active:duration-80 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-36 disabled:saturate-[0.4] [&_svg]:pointer-events-none [&_svg]:size-[1.1em] [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: PRIMARY,
        theme: PRIMARY,
        destructive: `[--lw-on-tone:var(--lw-color-white)] [--lw-tone:var(--lw-color-danger-strong)] ${PRIMARY}`,
        secondary:
          'lw-glass text-lw-paper hover:bg-white/10 active:bg-transparent',
        outline:
          'text-foreground inset-ring inset-ring-input hover:bg-white/8 active:bg-white/14',
        ghost: 'hover:bg-white/8 active:bg-white/14',
        link: 'text-tone-light underline-offset-4 hover:underline'
      },
      // The kit's three heights: 56 for the main action, 46, 34 inline.
      size: {
        default: 'h-[46px] px-[22px] text-[15px]',
        sm: 'h-[34px] px-4 text-[13px]',
        lg: 'h-14 px-7 text-lg',
        icon: 'size-[46px]',
        'icon-sm': 'size-[34px]'
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default'
    }
  }
)

export interface ButtonProps
  extends
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = 'Button'

export { Button, buttonVariants }
