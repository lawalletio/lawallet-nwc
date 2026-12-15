'use client'

import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

interface StatCardProps {
  title: string
  /**
   * Optional shorter title shown only on mobile (below the `sm` breakpoint).
   * Falls back to `title` when unset. Useful when the desktop label is long
   * enough to truncate in a compact mobile stat grid (e.g. "Lightning
   * addresses" → "Addresses").
   */
  titleMobile?: string
  value: string | number | undefined
  description?: string
  badge?: { label: string; variant?: BadgeProps['variant'] }
  unit?: string
  /**
   * Short text rendered immediately before the value, such as a currency
   * symbol ("$"). Never an emoji: for sats pass `unit="sats"` instead.
   */
  prefix?: string
  secondary?: string
  loading?: boolean
  className?: string
  /**
   * If set, the card renders as a Link to this path and gets a subtle
   * hover affordance (a corner arrow, unless a badge takes its place) so admins can drill into the full-page view of
   * whatever the stat summarizes (e.g. the users list behind the
   * "Total users" card).
   */
  href?: string
}

export function StatCard({
  title,
  titleMobile,
  value,
  description,
  badge,
  unit,
  prefix,
  secondary,
  loading,
  className,
  href
}: StatCardProps) {
  const card = (
    <Card className={cn('h-full', className)}>
      <CardContent className="flex h-full flex-col gap-2 p-4 sm:gap-3 sm:p-6">
        <div className="flex min-h-6 items-center justify-between gap-2">
          {/* Wraps on a phone, where the mono caps of a 3-up grid would cut a
              two-word label to fragments; one line from sm up. */}
          <span className="lw-label min-w-0 py-0.5 text-[11px] leading-tight sm:truncate sm:text-xs sm:leading-none">
            {titleMobile ? (
              <>
                <span className="sm:hidden">{titleMobile}</span>
                <span className="hidden sm:inline">{title}</span>
              </>
            ) : (
              title
            )}
          </span>
          {badge ? (
            <Badge variant={badge.variant ?? 'secondary'} className="shrink-0">
              {badge.label}
            </Badge>
          ) : (
            href && (
              <ArrowUpRight
                aria-hidden
                className="size-4 shrink-0 text-subtle transition-[transform,translate,scale,rotate,color] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-foreground"
              />
            )
          )}
        </div>
        {loading ? (
          <Skeleton className="h-[29px] w-20 sm:h-[38px] sm:w-28" />
        ) : (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            {prefix && (
              <span className="text-lg font-semibold text-muted-foreground sm:text-2xl">
                {prefix}
              </span>
            )}
            <span className="lw-balance truncate text-[28px] sm:text-4xl">
              {value ?? '—'}
            </span>
            {unit && (
              <span className="text-xs font-medium text-muted-foreground sm:text-sm">
                {unit}
              </span>
            )}
            {secondary && (
              <span className="text-xs text-muted-foreground sm:text-sm">
                {secondary}
              </span>
            )}
          </div>
        )}
        {description && (
          <p className="hidden text-sm text-muted-foreground sm:line-clamp-2">
            {description}
          </p>
        )}
      </CardContent>
    </Card>
  )

  // When href is provided, wrap the whole card in a Link so the entire
  // surface is clickable (not just an inner chevron). The `block` class
  // keeps the card filling the grid cell the way it did before.
  if (href) {
    return (
      <Link
        href={href}
        className="group block rounded-3xl transition-transform active:scale-[0.985] active:duration-80"
      >
        {card}
      </Link>
    )
  }
  return card
}
