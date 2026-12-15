'use client'

import { cn } from '@/lib/utils'

interface AmountDisplayProps {
  /** Keypad string (may include trailing `.` or leading `0`). */
  value: string
  unit?: string
  className?: string
  subline?: string
}

/**
 * Large tabular display for amount input. Groups integer digits with
 * commas but preserves the raw decimal tail so a trailing `.` or `5.0`
 * doesn't get reformatted while the user is still typing.
 */
export function AmountDisplay({
  value,
  unit = 'sats',
  className,
  subline
}: AmountDisplayProps) {
  const formatted = formatKeypadValue(value)

  return (
    <div className={cn('flex flex-col items-center gap-3 py-8', className)}>
      <div className="flex max-w-full items-baseline justify-center gap-2">
        <span
          className={cn(
            'lw-balance whitespace-nowrap text-foreground',
            amountSizeClass(formatted)
          )}
        >
          {formatted}
        </span>
        <span className="shrink-0 text-xl font-medium text-muted-foreground">
          {unit}
        </span>
      </div>
      {subline && (
        <span className="text-[15px] tabular-nums text-muted-foreground">
          {subline}
        </span>
      )}
    </div>
  )
}

/**
 * The size of a headline amount, by how many characters it has: 64px for
 * everyday amounts, stepping down so twelve digits still fit a phone without
 * wrapping. A class per step, so the size never animates.
 */
export function amountSizeClass(formatted: string): string {
  const length = formatted.length
  if (length <= 6) return 'text-[64px]'
  if (length <= 8) return 'text-[52px]'
  if (length <= 10) return 'text-[44px]'
  if (length <= 12) return 'text-[36px]'
  return 'text-[28px]'
}

function formatKeypadValue(raw: string): string {
  if (!raw) return '0'
  const [intPartRaw, decimalPart] = raw.split('.')
  const intPart = intPartRaw ?? '0'
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (raw.includes('.')) {
    return `${grouped}.${decimalPart ?? ''}`
  }
  return grouped
}
