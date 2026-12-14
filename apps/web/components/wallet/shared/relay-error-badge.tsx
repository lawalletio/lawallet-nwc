'use client'

import { AlertCircle, RefreshCw } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { type NwcStatus } from '@/lib/client/use-nwc-balance'
import { useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

interface RelayErrorBadgeProps {
  status: NwcStatus
  error: Error | null
  /** Whether a cached value is currently rendering behind the badge. */
  hasCachedValue: boolean
  /** Calls `useNwcBalance().refetch()`. */
  onRetry: () => void
  className?: string
}

/**
 * Inline indicator for the wallet relay's connection state.
 *
 * - `connected` + no error → renders nothing.
 * - `disconnected` (or any error) with a cached value showing → small alert
 *   mark in the danger colour, tappable to open a popover with the actual error message and a
 *   Retry action. The wallet stays usable; the dot just signals "stale".
 * - `disconnected` with no cache → a more prominent red chip with an
 *   AlertCircle icon, same popover behaviour. The user has nothing to
 *   look at while disconnected so we make the failure obvious.
 *
 * Uses Radix Popover (already installed); the trigger is the badge itself
 * so taps and clicks both feel natural on touch.
 */
export function RelayErrorBadge({
  status,
  error,
  hasCachedValue,
  onRetry,
  className
}: RelayErrorBadgeProps) {
  const t = useT()
  const inError = status === 'disconnected' || error !== null
  if (!inError) return null

  const message = humaniseError(error, t)

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          // Only the dot variant needs a label; the pill's visible text names it.
          aria-label={hasCachedValue ? t.shared.relay.badge : undefined}
          className={cn(
            'inline-flex items-center text-danger transition-[transform,translate,scale,rotate,background-color] duration-140 ease-ui active:scale-[0.96] active:duration-80',
            hasCachedValue
              ? // A 20px mark next to the balance; the pseudo-element gives
                // it a 44px touch target.
                'relative size-5 justify-center rounded-full after:absolute after:-inset-3 hover:bg-danger/14'
              : 'h-7 gap-1.5 rounded-pill border border-danger/40 bg-danger/14 px-2.5 text-xs font-semibold hover:bg-danger/24',
            className
          )}
        >
          {hasCachedValue ? (
            <AlertCircle className="size-4" aria-hidden />
          ) : (
            <>
              <AlertCircle className="size-3.5" />
              {t.shared.relay.offline}
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="center" className="w-72">
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-danger" />
            <div className="flex flex-col gap-1">
              <p className="text-sm font-semibold text-foreground">
                {t.shared.relay.title}
              </p>
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                {message}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onRetry}
            className="self-start"
          >
            <RefreshCw />
            {t.common.retry}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function humaniseError(error: Error | null, t: Dict): string {
  if (!error) return t.shared.relay.generic
  const msg = error.message
  if (/reply timeout/i.test(msg)) return t.shared.relay.timeout
  if (/failed to connect/i.test(msg)) return t.shared.relay.unreachable
  return msg
}
