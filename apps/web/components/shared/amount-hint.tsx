import { CircleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Under a field where an amount is typed: the amount as the app understood it,
 * which is the one it will use, or why it cannot go on.
 */
export function AmountHint({
  id,
  text,
  understood,
  error,
  required
}: {
  id: string
  /** What is in the field. */
  text: string
  /** The amount, formatted; null when it could not be told. */
  understood: string | null
  error: string
  /** Say so when the field is empty too: it was filled in, and cannot stay blank. */
  required?: boolean
}) {
  if (!text.trim() && !required) return null
  return (
    <p
      id={id}
      aria-live="polite"
      className={cn(
        'flex animate-fade items-start gap-1.5 text-[13px] leading-snug tabular-nums',
        understood === null ? 'text-danger' : 'text-muted-foreground'
      )}
    >
      {understood === null && (
        <CircleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
      )}
      {understood ?? error}
    </p>
  )
}

/** For the admin screens, which are in English. */
export const ARS_UNCLEAR =
  'That amount is not clear. Write it like 20000 or 20.000,50.'
export const SATS_UNCLEAR = 'Sats are whole. Write them like 1000 or 1,000.'
