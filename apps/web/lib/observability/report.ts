import { after } from 'next/server'
import { getCurrentReqId } from '@/lib/logger'

/**
 * Sends a handled failure to Sentry. `handleApiError` only captures thrown
 * 5xx errors, so failures that are logged and answered gracefully (money
 * moved but no ledger row, a preimage mismatch, a reconcile pass that gave
 * up) never reached it. Pass the log key as a string when there is no Error.
 *
 * Gated on `SENTRY_DSN` the same way as `error-handler.ts`. Fire-and-forget:
 * reporting must never change the caller's outcome.
 */
export function reportError(
  err: unknown,
  area: string,
  level: 'error' | 'warning' = 'error'
): void {
  if (!process.env.SENTRY_DSN) return
  const error = typeof err === 'string' ? new Error(err) : err
  keepAlive(
    import('@sentry/nextjs').then(Sentry => {
      Sentry.captureException(error, {
        level,
        tags: { area, reqId: getCurrentReqId() }
      })
      return Sentry.flush(SENTRY_FLUSH_MS)
    })
  )
}

const SENTRY_FLUSH_MS = 2000

/**
 * Lets work started after the response finish. A serverless instance can
 * freeze as soon as the response is out, so the promise is handed to
 * `after()`. For a Sentry send that means flushing too, since
 * `captureException` only queues the event. Outside a request scope `after`
 * throws and the work simply runs untracked. Shared with the error handler's
 * own capture and with best-effort cleanups that must not block a response.
 */
export function keepAlive(send: Promise<unknown>): void {
  const settled = send.catch(() => {})
  try {
    after(settled)
  } catch {
    // Not in a request scope — the send is already running.
  }
}
