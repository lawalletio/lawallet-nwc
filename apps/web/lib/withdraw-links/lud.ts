import { NextResponse } from 'next/server'
import type { LUD03CallbackError, LUD03CallbackSuccess } from '@/types/lnurl'
import { ApiError } from '@/types/server/errors'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'

/**
 * LNURL speaks `{status: 'ERROR', reason}` with HTTP 200, not REST errors.
 * Only our own expected failures carry their message; anything else is a
 * generic reason so internals never reach a wallet.
 */
export function ludError(err: unknown): NextResponse<LUD03CallbackError> {
  const expected = err instanceof ApiError && err.statusCode < 500
  if (!expected) {
    logger.error({ err }, 'withdraw_link.lnurl_error')
    reportError(err, 'withdraw-link')
  }
  const reason = expected
    ? err.message
    : 'This withdraw link is temporarily unavailable.'
  return NextResponse.json({ status: 'ERROR', reason })
}

export function ludOk(): NextResponse<LUD03CallbackSuccess> {
  return NextResponse.json({ status: 'OK' })
}
