'use client'

import * as React from 'react'
import { ChevronLeft } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { BrandLogotype } from '@/components/ui/brand-logotype'

// A quiet bar on Night with a white 6% hairline. No blur: it scrolls with
// the page.
const BAR =
  'flex h-14 items-center justify-between border-b border-white/6 bg-background px-4'

interface TopbarMobileProps extends React.HTMLAttributes<HTMLDivElement> {
  type?: 'page' | 'subpage'
  title?: string
  onBack?: () => void
  avatar?: string
  logo?: React.ReactNode
  rightAction?: React.ReactNode
}

const TopbarMobile = React.forwardRef<HTMLDivElement, TopbarMobileProps>(
  (
    {
      className,
      type = 'page',
      title,
      onBack,
      avatar,
      logo,
      rightAction,
      ...props
    },
    ref
  ) => {
    if (type === 'subpage') {
      return (
        <div ref={ref} className={cn(BAR, className)} {...props}>
          <div className="flex shrink-0 items-center">
            {/* 34px pill; the `after` box makes it a 44px touch target. */}
            <Button
              variant="secondary"
              size="sm"
              onClick={onBack}
              className="relative gap-1 pl-2.5 after:absolute after:-inset-x-1 after:-inset-y-[5px]"
            >
              <ChevronLeft className="size-4" />
              <span>Back</span>
            </Button>
          </div>

          {/* Title is right-aligned between the Back button and the
              right-action slot. The font-size scales fluidly with the
              viewport so long lightning addresses shrink instead of
              overflowing; `truncate` is the last-resort safety net. */}
          <span
            className="min-w-0 flex-1 truncate pl-3 text-right text-[clamp(0.75rem,3.2vw,1rem)] font-semibold tracking-tight text-foreground"
            title={title}
          >
            {title}
          </span>

          <div className="flex items-center shrink-0 justify-end">
            {rightAction}
          </div>
        </div>
      )
    }

    return (
      <div ref={ref} className={cn(BAR, className)} {...props}>
        <div className="flex items-center">
          {avatar ? (
            <img
              src={avatar}
              alt="Avatar"
              className="size-9 rounded-full object-cover"
            />
          ) : (
            <div className="size-9 rounded-full bg-white/8" />
          )}
        </div>

        <div className="flex items-center justify-center">
          {logo ?? (
            <BrandLogotype width={100} height={24} className="h-6 w-auto" />
          )}
        </div>

        <div className="flex items-center min-w-[36px] justify-end">
          {rightAction}
        </div>
      </div>
    )
  }
)
TopbarMobile.displayName = 'TopbarMobile'

export { TopbarMobile }
export type { TopbarMobileProps }
