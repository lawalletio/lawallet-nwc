'use client'

import React from 'react'
import { useRouter } from 'next/navigation'
import { ChevronLeft, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

interface ScreenHeaderProps {
  title?: string
  /** Override the default "go back" behaviour. */
  onBack?: () => void
  /** Use X instead of chevron (for modal-like flow screens). */
  closeStyle?: boolean
  /** Right-side action (e.g. a "Skip" button). */
  trailing?: React.ReactNode
  className?: string
}

export function ScreenHeader({
  title,
  onBack,
  closeStyle = false,
  trailing,
  className
}: ScreenHeaderProps) {
  const t = useT()
  const router = useRouter()
  const Icon = closeStyle ? X : ChevronLeft

  function back() {
    if (onBack) return onBack()
    router.back()
  }

  return (
    <header
      className={cn(
        // No border and no blur: the bar fades into the page's light, and
        // whatever scrolls under it fades out with it. From sm the column is
        // narrower than the window, so the fade moves to a full-bleed layer
        // instead of painting a column-wide box over the light. A host that
        // clips must clip only vertically (`overflow-y-clip`) to let it bleed.
        'sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between bg-linear-to-b from-background via-background/80 to-transparent px-2',
        'sm:bg-none sm:before:absolute sm:before:inset-y-0 sm:before:left-1/2 sm:before:-z-10 sm:before:w-screen sm:before:-translate-x-1/2 sm:before:bg-linear-to-b sm:before:from-background sm:before:via-background/80 sm:before:to-transparent',
        className
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={back}
        aria-label={t.shared.goBack}
        className="text-xl"
      >
        <Icon />
      </Button>

      {title && (
        <h1 className="pointer-events-none absolute left-1/2 max-w-[60%] -translate-x-1/2 truncate text-[17px] font-semibold tracking-tight text-foreground">
          {title}
        </h1>
      )}

      <div className="flex min-w-[46px] items-center justify-end">
        {trailing}
      </div>
    </header>
  )
}
