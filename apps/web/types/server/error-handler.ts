import { NextResponse } from 'next/server'

import { buildErrorResponse } from './api-response'
import {
  ApiError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError
} from './errors'
import { getCurrentReqId, withRequestLogging } from '@/lib/logger'
import { logger } from '@/lib/logger'
import { redactPathBearerTokens } from '@/lib/observability/pii'
import { keepAlive } from '@/lib/observability/report'
import { checkMaintenance } from '@/lib/middleware/maintenance'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import {
  Prisma,
  type ActivityCategory,
  type ActivityLevel
} from '@/lib/generated/prisma'
import {
  TransactionTimeoutError,
  TransactionConnectionError
} from '@/lib/prisma-transaction'

function isPrismaKnownRequestError(
  error: unknown
): error is Error & { code: string } {
  return error instanceof Prisma.PrismaClientKnownRequestError
}

function isPrismaClientError(error: unknown): error is Error {
  return (
    error instanceof Prisma.PrismaClientValidationError ||
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientRustPanicError
  )
}

export const toApiError = (error: unknown): ApiError => {
  if (error instanceof ApiError) {
    return error
  }

  // Handle custom transaction errors before generic Prisma errors.
  // Don't expose timing details (elapsedMs/timeoutMs) in the response.
  if (error instanceof TransactionTimeoutError) {
    const e = new ServiceUnavailableError('Database operation timed out')
    ;(e as any).cause = error
    return e
  }
  if (error instanceof TransactionConnectionError) {
    const e = new ServiceUnavailableError('Database connection failed')
    ;(e as any).cause = error
    return e
  }

  // Prisma error messages embed schema and query details — never serialize
  // them to clients. Map the well-known codes to proper status codes and keep
  // the original error as `cause` for logs/Sentry.
  if (isPrismaKnownRequestError(error)) {
    // `cause` is for the log only (its stack, via the pino serializer); the
    // response is built from the message, code and details.
    if (error.code === 'P2002') {
      const e = new ConflictError('A record with this value already exists')
      ;(e as any).cause = error
      return e
    }
    if (error.code === 'P2025') {
      const e = new NotFoundError('Record not found')
      ;(e as any).cause = error
      return e
    }
    return new InternalServerError('Database error', { cause: error })
  }
  if (isPrismaClientError(error)) {
    return new InternalServerError('Database error', { cause: error })
  }

  // An outbound fetch hit its AbortSignal.timeout(): the upstream is slow,
  // not us. 503 with a retry hint instead of a bare 500.
  if (error instanceof Error && error.name === 'TimeoutError') {
    const e = new ServiceUnavailableError(
      "An external service didn't respond in time. Please try again."
    )
    ;(e as any).cause = error
    return e
  }

  if (error instanceof Error) {
    // Fixed message: a plain Error's text describes internals (library
    // messages, file paths, SQL) and must not reach the client.
    return new InternalServerError('Internal server error', { cause: error })
  }

  return new InternalServerError('Unexpected error')
}

// Skip these 4xx codes in the activity log — they're normal client behavior
// (expired tokens, 404s on poll endpoints, rate limits) and would swamp the
// admin UI with noise. 413 is here because oversized bodies are rejected
// BEFORE authentication on the webhook path: logging them would turn the
// memory-exhaustion fix into a DB-write amplification vector.
const QUIET_CLIENT_ERRORS = new Set([401, 403, 404, 413, 429])

function inferCategoryFromPath(pathname: string | undefined): ActivityCategory {
  if (!pathname) return 'SERVER'
  if (pathname.startsWith('/api/invoices')) return 'INVOICE'
  if (
    pathname.startsWith('/api/cards') ||
    pathname.startsWith('/api/card-designs')
  )
    return 'CARD'
  if (
    pathname.startsWith('/api/wallet/addresses') ||
    pathname.includes('/lightning-address')
  )
    return 'ADDRESS'
  if (
    pathname.startsWith('/api/wallet/nwc-connections') ||
    pathname.includes('/nwc')
  )
    return 'NWC'
  if (
    pathname.startsWith('/api/users') ||
    pathname.startsWith('/api/jwt') ||
    pathname.startsWith('/api/admin') ||
    pathname.startsWith('/api/root')
  )
    return 'USER'
  return 'SERVER'
}

function eventCodeForError(
  category: ActivityCategory,
  isServerError: boolean,
  isDbError: boolean
): string {
  if (isDbError) return ActivityEvent.SERVER_DATABASE_ERROR
  if (isServerError) return ActivityEvent.SERVER_UNHANDLED_ERROR
  switch (category) {
    case 'USER':
      return ActivityEvent.USER_ERROR
    case 'ADDRESS':
      return ActivityEvent.ADDRESS_ERROR
    case 'CARD':
      return ActivityEvent.CARD_ERROR
    case 'NWC':
      return ActivityEvent.NWC_CONNECTION_ERROR
    case 'INVOICE':
      return ActivityEvent.INVOICE_GENERATION_FAILED
    default:
      return ActivityEvent.SERVER_UNHANDLED_ERROR
  }
}

export const handleApiError = (
  error: unknown,
  headers?: HeadersInit,
  request?: Request,
  { lnurl = false }: { lnurl?: boolean } = {}
): NextResponse => {
  const apiError = toApiError(error)
  const responseBody = {
    ...buildErrorResponse(apiError.message, apiError.code, apiError.details),
    // What an LNURL wallet reads instead of our own envelope (LUD-01).
    ...(lnurl ? { status: 'ERROR', reason: apiError.message } : {})
  }

  // Log errors with context. When the original error was mapped to a
  // sanitized ApiError (e.g. Prisma P2002 → 409), keep its name/message for
  // server-side debugging — the client only ever sees the sanitized shape.
  // An expected client error (4xx) is not a server fault: warn, not error.
  logger[apiError.statusCode >= 500 ? 'error' : 'warn'](
    {
      err: apiError,
      originalError:
        error instanceof ApiError
          ? undefined
          : error instanceof Error
            ? { name: error.name, message: error.message }
            : // Not an Error (libraries reject with bare strings): without
              // this the thrown value is gone.
              { thrown: String(error) },
      statusCode: apiError.statusCode,
      code: apiError.code,
      details: apiError.details
    },
    'api.error'
  )

  // Compute the pathname once, with bearer-token segments masked out. Used
  // for both the Sentry `tags.path` capture and the ActivityLog `pathname`
  // field so neither sink persists bearer tokens to a third party or to the
  // operator's own audit table. See `redactPathBearerTokens` for which
  // routes are masked.
  const redactedPath =
    request instanceof Request
      ? redactPathBearerTokens(safePathname(request.url))
      : undefined
  // Forward 5xx to Sentry when configured. withErrorHandling swallows the
  // throw (Next's onRequestError never fires for these routes), so this is
  // THE server capture seam. Fire-and-forget: a Sentry failure must never
  // change the response. A 503 thrown on purpose (maintenance mode, a route
  // that logged its own upstream failure and answered 503) is expected and is
  // not captured here; one that wraps a `cause` is a database or upstream
  // failure mapped by toApiError.
  if (
    apiError.statusCode >= 500 &&
    process.env.SENTRY_DSN &&
    !(apiError instanceof ServiceUnavailableError && !apiError.cause)
  ) {
    try {
      keepAlive(
        import('@sentry/nextjs').then(Sentry => {
          // Capture the original error when available for better grouping.
          Sentry.captureException(apiError.cause ?? apiError, {
            tags: {
              reqId: getCurrentReqId(),
              code: apiError.code,
              // Use the redacted route-pattern, never the raw pathname —
              // dynamic segments on /api/cards/otc/[otc] and
              // /api/remote-connections/[externalDeviceKey] are bearer tokens
              // and would otherwise leak to Sentry via tags.path.
              path: redactedPath
            }
          })
          return Sentry.flush(2000)
        })
      )
    } catch {
      // ignore — observability must not affect the request path
    }
  }

  // Mirror qualifying errors into the ActivityLog audit trail.
  const statusCode = apiError.statusCode
  const shouldLog =
    statusCode >= 500 ||
    (statusCode >= 400 && !QUIET_CLIENT_ERRORS.has(statusCode))
  if (shouldLog) {
    const isServerError = statusCode >= 500
    const isDbError =
      isPrismaKnownRequestError(error) ||
      isPrismaClientError(error) ||
      error instanceof TransactionTimeoutError ||
      error instanceof TransactionConnectionError
    const category: ActivityCategory = isDbError
      ? 'SERVER'
      : inferCategoryFromPath(redactedPath)
    const level: ActivityLevel = isServerError ? 'ERROR' : 'WARN'
    const method = request instanceof Request ? request.method : undefined
    // Persist the redacted route-pattern (not the raw pathname) for the same
    // reason as `tags.path` above — bearer tokens must not reach the audit
    // log either. Both sinks get the same redacted value here.
    logActivity.fireAndForget({
      category,
      event: eventCodeForError(category, isServerError, isDbError),
      level,
      message: `${method ?? 'REQUEST'} ${redactedPath ?? '?'} failed: ${apiError.message}`,
      metadata: {
        statusCode,
        code: apiError.code,
        method,
        pathname: redactedPath
      }
    })
  }

  // Build response headers
  const responseHeaders = new Headers(headers)

  // Add Retry-After header for rate limit errors
  if (apiError instanceof TooManyRequestsError) {
    responseHeaders.set('Retry-After', apiError.retryAfter.toString())
  } else if (apiError.statusCode === 503) {
    responseHeaders.set('Retry-After', '30')
  }

  return NextResponse.json(responseBody, {
    status: apiError.statusCode,
    headers: responseHeaders
  })
}

function safePathname(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).pathname
  } catch {
    return undefined
  }
}

type RouteHandler<
  TResponse extends Response = Response,
  TArgs extends unknown[] = unknown[]
> = (...args: TArgs) => Promise<TResponse>

export const withErrorHandling = <
  TResponse extends Response,
  TArgs extends unknown[] = unknown[]
>(
  handler: RouteHandler<TResponse, TArgs>,
  options?: {
    headers?: HeadersInit
    slowRequestThreshold?: number
    /** Adds the LNURL `status` and `reason` to every error body. */
    lnurl?: boolean
  }
) => {
  // Error conversion and the maintenance gate run INSIDE the request-logging
  // scope, so the error log, the Sentry tag, the ActivityLog row and the
  // `x-request-id` response header all carry the request's reqId.
  return withRequestLogging(async (...args: TArgs) => {
    const request = args[0]
    try {
      if (request instanceof Request) {
        await checkMaintenance(request)
      }
      return await handler(...args)
    } catch (error) {
      return handleApiError(
        error,
        options?.headers,
        request instanceof Request ? request : undefined,
        options
      )
    }
  })
}
