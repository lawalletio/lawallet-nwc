import { cn } from '@/lib/utils'

/**
 * Social-media style verified check: a blue rosette with a white tick.
 * Pops in on mount, so it lands with a little flourish right after the
 * claim is published.
 */
export function VerifiedBadge({
  label,
  className
}: {
  label: string
  className?: string
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      role="img"
      aria-label={label}
      className={cn('animate-success-pop size-4 shrink-0', className)}
    >
      <title>{label}</title>
      <path
        d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"
        fill="#1d9bf0"
        stroke="#1d9bf0"
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
      <path
        d="m8.5 12 2.5 2.5 4.5-5"
        fill="none"
        stroke="#fff"
        strokeWidth={2.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
