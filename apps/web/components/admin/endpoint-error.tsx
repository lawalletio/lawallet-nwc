'use client'

import React from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { cn } from '@/lib/utils'

/**
 * Visual banner for "the server / database failed us" states.
 *
 * Renders nothing when `error` is null, so callers can drop it inline at the
 * top of a page without extra conditionals:
 *
 * ```tsx
 * const { data, error, refetch } = useApi<...>('/api/users/me')
 * return (
 *   <>
 *     <EndpointError error={error} onRetry={refetch} />
 *     {!error && ...normal UI...}
 *   </>
 * )
 * ```
 *
 * Surfacing the original error message matters: when Postgres is down the
 * server's `InternalServerError` already carries a useful string ("database
 * unavailable", "ECONNREFUSED", etc.) and we shouldn't swallow it behind a
 * generic "something went wrong" — users debugging their own self-hosted
 * instance need the real cause.
 */
export interface EndpointErrorProps {
  error: Error | null | undefined
  /** Human-readable label for what failed to load. Shown in the heading. */
  label?: string
  /** Callback to re-run the failed fetch. Usually the `refetch` from useApi. */
  onRetry?: () => void
  className?: string
}

export function EndpointError({
  error,
  label = 'Service unavailable',
  onRetry,
  className = ''
}: EndpointErrorProps) {
  if (!error) return null

  return (
    <Alert
      variant="destructive"
      className={cn('flex animate-fade items-start gap-3 p-3.5', className)}
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-danger/15">
        <AlertTriangle className="size-4 text-danger" />
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <h3 className="text-sm font-semibold">{label}</h3>
        <p className="wrap-break-word text-[13px] text-muted-foreground">
          {error.message || 'Unknown error'}
        </p>
      </div>
      {onRetry && (
        <Button
          variant="outline"
          size="sm"
          onClick={onRetry}
          className="shrink-0"
        >
          <RefreshCw />
          Retry
        </Button>
      )}
    </Alert>
  )
}
