import { cn } from '@/lib/utils'

/**
 * Social-media style verified check: a rosette in the page's tone (the
 * community's colour, never a fixed blue) with the tick in the tone's own
 * label colour. Pops in on mount, so it lands with a little flourish right
 * after the claim is published.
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
      className={cn(
        'size-4 shrink-0 animate-[success-pop_var(--lw-duration-base)_var(--lw-ease-out)_both]',
        className
      )}
    >
      <title>{label}</title>
      <path
        d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"
        className="fill-primary stroke-primary"
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
      <path
        d="m8.5 12 2.5 2.5 4.5-5"
        fill="none"
        className="stroke-primary-foreground"
        strokeWidth={2.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
