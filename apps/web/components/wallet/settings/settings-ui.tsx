'use client'

import React from 'react'
import { Check, ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

/**
 * The shared chrome of the wallet settings screens, in the brand kit's
 * list-row form: a back bar, a heavy title, `lw-label` section eyebrows, and
 * `lw-card` groups of 64px rows split by hairlines.
 */

/** Sticky back bar plus the screen's title. */
export function SettingsHeader({
  title,
  onBack
}: {
  title: string
  onBack: () => void
}) {
  const t = useT()
  return (
    <>
      {/* No border and no blur, like the wallet's ScreenHeader: the bar fades
          into the page's light, and what scrolls under it fades with it. Solid
          down past the glass button (it ends at 55 of 64px), so rows never
          read through it. The fade is a full-bleed layer, so on a wide screen
          it never draws a column-wide box over the light. */}
      <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center px-4 before:absolute before:inset-y-0 before:left-1/2 before:-z-10 before:w-screen before:-translate-x-1/2 before:bg-linear-to-b before:from-background before:from-87% before:to-transparent">
        <Button
          type="button"
          variant="secondary"
          onClick={onBack}
          className="pl-3.5"
        >
          <ChevronLeft />
          {t.common.back}
        </Button>
      </header>
      <h1 className="lw-headline animate-fade px-5 pb-2 pt-2">{title}</h1>
    </>
  )
}

export function SettingsSection({
  title,
  children,
  className
}: {
  title: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <section className={cn('flex flex-col gap-3', className)}>
      <h2 className="lw-label px-2">{title}</h2>
      {children}
    </section>
  )
}

/** A card of rows. Hairlines between rows come from the group, not the row. */
export function SettingsGroup({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'lw-card flex flex-col divide-y divide-white/8 overflow-hidden rounded-3xl',
        className
      )}
      {...props}
    />
  )
}

/** Row geometry: 64px, 16px side padding, 12px between its parts. */
export const settingsRowClass =
  'flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left'

/** Hover, press and focus for a row that is a link or a button. The focus
    outline sits inside the row because the group clips its overflow. */
export const settingsRowInteractiveClass =
  'transition-[background-color,transform,translate,scale,rotate] hover:bg-white/3 active:scale-[0.985] active:bg-white/5 active:duration-80 focus-visible:-outline-offset-2'

const DISC_TONES = {
  tone: 'bg-white/8 text-tone-light',
  neutral: 'bg-white/8 text-foreground',
  quiet: 'bg-white/8 text-subtle',
  danger: 'bg-danger/14 text-danger'
}

/** The 40px disc that leads a row. */
export function IconDisc({
  tone = 'tone',
  className,
  children
}: {
  tone?: keyof typeof DISC_TONES
  className?: string
  children: React.ReactNode
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-full [&_svg]:size-5',
        DISC_TONES[tone],
        className
      )}
    >
      {children}
    </span>
  )
}

/** A row's title with an optional second line. */
export function RowText({
  title,
  hint,
  className
}: {
  title: React.ReactNode
  hint?: React.ReactNode
  className?: string
}) {
  return (
    <span className={cn('flex min-w-0 flex-1 flex-col gap-0.5', className)}>
      <span className="truncate text-base font-medium text-foreground">
        {title}
      </span>
      {hint ? (
        <span className="truncate text-[13px] text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </span>
  )
}

/** The trailing mark of a radio row: a ring that fills with the tone. */
export function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full',
        checked
          ? 'bg-primary text-primary-foreground'
          : 'inset-ring-[1.5px] inset-ring-white/30'
      )}
    >
      {checked ? (
        <Check className="animate-pop size-3.5" strokeWidth={3} />
      ) : null}
    </span>
  )
}

/** The caption under a group. */
export function SettingsHint({
  className,
  ...props
}: React.ComponentProps<'p'>) {
  return (
    <p
      className={cn('px-2 text-[13px] leading-relaxed text-subtle', className)}
      {...props}
    />
  )
}

/** Empty and error states: what is missing, then the way out. */
export function SettingsEmpty({
  icon,
  tone = 'neutral',
  title,
  body,
  children,
  className
}: {
  icon: React.ReactNode
  tone?: keyof typeof DISC_TONES
  title: string
  body: string
  children?: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'lw-card flex flex-col items-center gap-4 rounded-3xl px-6 py-10 text-center',
        className
      )}
    >
      <IconDisc tone={tone} className="size-12 [&_svg]:size-6">
        {icon}
      </IconDisc>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {title}
        </h2>
        <p className="mx-auto max-w-64 text-sm leading-relaxed text-muted-foreground">
          {body}
        </p>
      </div>
      {children}
    </div>
  )
}
