'use client'

import type { CSSProperties, ReactNode } from 'react'
import Image from 'next/image'
import { ChevronLeft, CircleAlert } from 'lucide-react'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { Button } from '@/components/ui/button'
import {
  DEFAULT_ISOTYPO_SRC,
  useBrandLogotypes
} from '@/lib/client/hooks/use-brand'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

/**
 * The frame every signed-out wallet screen shares: the logo on top, the
 * screen's content, and its actions pinned to the bottom. The page's light
 * comes from the layout around it (`lw-backdrop`), not from here.
 *
 * Entrance: content rises once. Give each block `animate-rise` and
 * `style={riseDelay(n)}`, in reading order.
 */

/** The nth beat of a screen's entrance: 80ms apart, five beats at most. */
export function riseDelay(index: number): CSSProperties {
  return { animationDelay: `${Math.min(index, 4) * 80}ms` }
}

/**
 * The wallet's light for a screen that sits outside the `(auth)` and `(app)`
 * layouts, sized to the phone-width column like theirs.
 */
export const AUTH_BACKDROP =
  'lw-backdrop [--lw-backdrop-w:min(100vw,28rem)] sm:[--lw-tone-pool-x:calc(50%+14rem)]'

export function AuthScreen({
  onBack,
  actions,
  actionsDelay = 3,
  className,
  children
}: {
  /** Shows the back button. */
  onBack?: () => void
  /** Pinned to the bottom: one primary button, then the quieter ones. */
  actions?: ReactNode
  /** Entrance beat of the actions block. */
  actionsDelay?: number
  className?: string
  children: ReactNode
}) {
  const t = useT()
  const { data: settings } = useSettings()
  const community = settings?.community_name?.trim() || 'LaWallet'
  const { isotypo } = useBrandLogotypes()
  // A community that uploaded only its isotype shows that mark and its name,
  // not the LaWallet wordmark the logotype falls back to.
  const isotypeOnly =
    !settings?.logotype_url?.trim() && isotypo !== DEFAULT_ISOTYPO_SRC

  return (
    <div
      className={cn(
        'flex flex-1 flex-col pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)]',
        className
      )}
    >
      <header className="grid h-[72px] shrink-0 grid-cols-[46px_1fr_46px] items-center">
        {onBack ? (
          <Button
            type="button"
            variant="secondary"
            size="icon"
            onClick={onBack}
            aria-label={t.shared.goBack}
            className="text-xl"
          >
            <ChevronLeft />
          </Button>
        ) : (
          <span aria-hidden />
        )}
        <div className="animate-fade flex min-w-0 justify-center">
          {isotypeOnly ? (
            <span className="flex min-w-0 items-center gap-2.5">
              <Image
                src={isotypo}
                alt=""
                width={28}
                height={28}
                className="size-7 shrink-0 rounded-md object-contain"
                unoptimized
              />
              <span className="truncate text-[17px] font-bold tracking-tight text-foreground">
                {community}
              </span>
            </span>
          ) : (
            <BrandLogotype
              width={140}
              height={28}
              alt={community}
              className="h-7 w-auto"
            />
          )}
        </div>
        <span aria-hidden />
      </header>

      <div className="flex flex-1 flex-col">{children}</div>

      {actions ? (
        <div
          className="animate-rise flex shrink-0 flex-col gap-3 pt-8"
          style={riseDelay(actionsDelay)}
        >
          {actions}
        </div>
      ) : null}
    </div>
  )
}

/** Title and lead: a heavy, tight headline over a quiet sentence. */
export function AuthIntro({
  eyebrow,
  title,
  lead,
  centered = false,
  display = false,
  className
}: {
  eyebrow?: ReactNode
  title: ReactNode
  lead?: ReactNode
  /** Only a hero is centred. */
  centered?: boolean
  /** Display size, for the hero. */
  display?: boolean
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-4',
        centered && 'items-center text-center',
        className
      )}
    >
      {eyebrow ? (
        <p className="lw-label lw-label-slashes animate-rise">{eyebrow}</p>
      ) : null}
      <h1
        className={cn(
          'animate-rise text-balance text-foreground',
          // The display size is fixed: the column is phone-width on every
          // screen, so the kit's viewport-based clamp would overshoot it.
          display ? 'lw-display text-[3.25rem]!' : 'lw-headline'
        )}
        style={riseDelay(eyebrow ? 1 : 0)}
      >
        {title}
      </h1>
      {lead ? (
        <p
          className="animate-rise text-[17px] leading-relaxed text-muted-foreground"
          style={riseDelay(eyebrow ? 2 : 1)}
        >
          {lead}
        </p>
      ) : null}
    </div>
  )
}

/** An error under a form: the danger colour with its icon. */
export function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="animate-fade flex items-start gap-2 text-sm leading-snug text-danger"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      {children}
    </p>
  )
}
