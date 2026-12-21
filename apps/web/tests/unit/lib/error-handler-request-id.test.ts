import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The REAL logger is under test here (its AsyncLocalStorage scope is the
// point), and it reads config at module load — stub config first.
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    isProduction: false,
    logPretty: false,
    maintenance: { enabled: false }
  }))
}))

// error-handler pulls in maintenance → settings → prisma; stub the DB edge.
vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: new Proxy({}, { get: (_, key) => key }),
  logActivity: { fireAndForget: vi.fn() }
}))

const { captureException } = vi.hoisted(() => ({
  captureException: vi.fn()
}))
vi.mock('@sentry/nextjs', () => ({ captureException }))

import { logActivity } from '@/lib/activity-log'
import { getCurrentReqId, logger } from '@/lib/logger'
import { checkMaintenance } from '@/lib/middleware/maintenance'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError, ServiceUnavailableError } from '@/types/server/errors'

const ORIGINAL_DSN = process.env.SENTRY_DSN
const request = () => new Request('http://localhost:3000/api/cards/123')

/** Records the reqId active in the logging scope at each call. */
function spyReqIds(method: 'error' | 'warn') {
  const seen: (string | undefined)[] = []
  vi.spyOn(logger, method).mockImplementation(() => {
    seen.push(getCurrentReqId())
  })
  return seen
}

// request.start / request.end / request.error go through a child logger.
const requestLog = { info: vi.fn(), error: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SENTRY_DSN = 'https://key@sentry.example.com/1'
  vi.spyOn(logger, 'child').mockReturnValue(requestLog as never)
})

afterEach(() => {
  vi.restoreAllMocks()
  if (ORIGINAL_DSN === undefined) delete process.env.SENTRY_DSN
  else process.env.SENTRY_DSN = ORIGINAL_DSN
})

describe('withErrorHandling request id on the error path', () => {
  it('tags the error log, Sentry, the activity log and the response with one reqId', async () => {
    const errors = spyReqIds('error')
    const activity: (string | undefined)[] = []
    vi.mocked(logActivity.fireAndForget).mockImplementation(() => {
      activity.push(getCurrentReqId())
    })

    const response = await withErrorHandling(async (_request: Request) => {
      throw new Error('boom')
    })(request())
    await vi.dynamicImportSettled()

    expect(response.status).toBe(500)
    const reqId = response.headers.get('x-request-id')
    expect(reqId).toBeTruthy()
    // Logged once (api.error), not a second time as request.error.
    expect(errors).toEqual([reqId])
    expect(requestLog.error).not.toHaveBeenCalled()
    expect(captureException.mock.calls[0][1].tags.reqId).toBe(reqId)
    expect(activity).toEqual([reqId])
  })

  it('logs an expected client error once, below error level', async () => {
    const errors = spyReqIds('error')
    const warnings = spyReqIds('warn')

    const response = await withErrorHandling(async (_request: Request) => {
      throw new NotFoundError()
    })(request())

    expect(response.status).toBe(404)
    const reqId = response.headers.get('x-request-id')
    expect(reqId).toBeTruthy()
    expect(warnings).toEqual([reqId])
    expect(errors).toEqual([])
    expect(requestLog.error).not.toHaveBeenCalled()
  })

  it('covers the maintenance gate with the same request scope', async () => {
    const warnings = spyReqIds('warn')
    const errors = spyReqIds('error')
    vi.mocked(checkMaintenance).mockRejectedValueOnce(
      new ServiceUnavailableError('Service is under maintenance')
    )

    const response = await withErrorHandling(
      async (_request: Request) => new Response('ok')
    )(request())

    expect(response.status).toBe(503)
    const reqId = response.headers.get('x-request-id')
    expect(reqId).toBeTruthy()
    expect([...errors, ...warnings]).toEqual([reqId])
  })
})
