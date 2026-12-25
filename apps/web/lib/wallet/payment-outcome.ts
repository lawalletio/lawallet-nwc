import { NOT_SENT, PaymentRejectedError } from '@/lib/wallet/drivers/errors'

export const TIMED_OUT = Symbol('timed out')

/** Resolves with TIMED_OUT after `ms`; the operation itself keeps running. */
export function waitAtMost<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Rejects with `message` after `ms`; the operation itself keeps running. */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  const result = await waitAtMost(promise, ms)
  if (result === TIMED_OUT) throw new Error(message)
  return result
}

/**
 * NIP-47 errors a wallet returns before any HTLC leaves it, and our own
 * `NOT_SENT` for a wallet that never got the request. Only these prove a
 * payment did not happen. Everything else — PAYMENT_FAILED, INTERNAL, OTHER,
 * a timeout, no code — may come from a wallet that gave up waiting while the
 * payment was still in flight (a payee can hold an HTLC open on purpose), so
 * its outcome stays unknown until a lookup proves it.
 */
export const PRE_FLIGHT_REJECTIONS: ReadonlySet<string> = new Set([
  'INSUFFICIENT_BALANCE',
  'QUOTA_EXCEEDED',
  'RESTRICTED',
  'UNAUTHORIZED',
  'NOT_IMPLEMENTED',
  'RATE_LIMITED',
  NOT_SENT
])

/** A wallet's error code as we compare it: `not-sent` reads `NOT_SENT`. */
export const normalizeCode = (code: string | null | undefined) =>
  (code ?? '').toUpperCase().replace(/[^A-Z0-9_]/g, '_')

/** The normalized code when it is one of `PRE_FLIGHT_REJECTIONS`, else null. */
export function asPreFlightCode(raw: string | null | undefined): string | null {
  const code = normalizeCode(raw)
  return PRE_FLIGHT_REJECTIONS.has(code) ? code : null
}

/** True when a wallet's error code proves nothing was sent. */
export function isPreFlightCode(code?: string): boolean {
  return asPreFlightCode(code) !== null
}

/** The rejection code when `error` proves nothing was sent, else null. */
export function preFlightRejectionCode(error: unknown): string | null {
  if (!(error instanceof PaymentRejectedError)) return null
  return asPreFlightCode(error.code)
}
