'use client'

import { useState } from 'react'
import { Check, CircleAlert, Pencil } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

/** The typed limit as a number, or NaN when it is not a whole number of sats. */
export function parseSpendLimit(text: string): number {
  return /^\d+$/.test(text) ? Number(text) : NaN
}

export function spendLimitValid(text: string, max: number): boolean {
  const limit = parseSpendLimit(text)
  return limit >= 1 && limit <= max
}

/**
 * The daily spend limit of a connection. Collapsed to a one-line summary
 * with an Edit button; it opens on its own while the value is invalid, so an
 * error is never hidden.
 */
export function SpendLimitField({
  id,
  value,
  onChange,
  max,
  disabled
}: {
  id: string
  value: string
  onChange: (value: string) => void
  max: number
  disabled?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const limit = parseSpendLimit(value)
  const valid = spendLimitValid(value, max)
  const open = editing || !valid
  const hintId = `${id}-hint`

  if (!open) {
    return (
      <div className="lw-inset flex items-center justify-between gap-3 rounded-xl p-4">
        <div className="min-w-0 space-y-1">
          <p className="text-[13px] text-muted-foreground">Daily limit</p>
          <p className="text-[15px] text-foreground">
            <span className="font-semibold tabular-nums">
              {limit.toLocaleString()} sats
            </span>{' '}
            <span className="text-muted-foreground">every 24 hours</span>
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="relative shrink-0 after:absolute after:-inset-[5px]"
          onClick={() => setEditing(true)}
          disabled={disabled}
          aria-label="Edit daily limit"
        >
          <Pencil />
          Edit
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>Daily limit (sats)</Label>
      <div className="flex gap-2">
        {/* The field with its unit: the number is tabular, the unit is a
            quiet suffix that never takes a click from the input. */}
        <div className="relative min-w-0 flex-1">
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            min={1}
            max={max}
            step={1}
            required
            autoFocus={editing}
            value={value}
            onChange={e => onChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && valid) {
                e.preventDefault()
                setEditing(false)
              }
            }}
            disabled={disabled}
            aria-invalid={!valid}
            aria-describedby={hintId}
            className="pr-14 tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span
            aria-hidden
            className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-subtle"
          >
            sats
          </span>
        </div>
        <Button
          type="button"
          variant="secondary"
          className="h-[50px] shrink-0"
          onClick={() => setEditing(false)}
          disabled={disabled || !valid}
        >
          <Check />
          Done
        </Button>
      </div>
      {/* One live region for both the hint and the error, so a screen
          reader hears the change. The error arrives with its icon. */}
      <p
        id={hintId}
        aria-live="polite"
        className={cn(
          'flex items-start gap-1.5 text-[13px] leading-snug',
          valid ? 'text-muted-foreground' : 'text-danger'
        )}
      >
        {!valid && (
          <CircleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
        )}
        <span>
          {valid
            ? `The app can send up to ${limit.toLocaleString()} sats every 24 hours, fees included, without asking you again.`
            : `Enter a whole number of sats from 1 to ${max.toLocaleString()}.`}
        </span>
      </p>
    </div>
  )
}
