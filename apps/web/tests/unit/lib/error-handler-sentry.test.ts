import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Logger reads config at module load — stub both before importing the SUT.
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => {
  const stub = {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
  return {
    logger: stub,
    createLogger: vi.fn(() => stub),
    withRequestLogging: (fn: unknown) => fn,
    getCurrentReqId: vi.fn(() => 'req-test')
  }
})

// error-handler pulls in maintenance → settings → prisma; stub the DB edge.
vi.mock('@/lib/prisma', () => ({ prisma: {} }))

// Activity log is fire-and-forget; stub so we don't pull in the event bus.
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {
    SERVER_DATABASE_ERROR: 'server.database_error',
    SERVER_UNHANDLED_ERROR: 'server.unhandled_error',
    USER_ERROR: 'user.error',
    ADDRESS_ERROR: 'address.error',
    CARD_ERROR: 'card.error',
    NWC_CONNECTION_ERROR: 'nwc.connection_error',
    INVOICE_GENERATION_FAILED: 'invoice.generation_failed'
  },
  logActivity: { fireAndForget: vi.fn() }
}))

const { captureException } = vi.hoisted(() => ({
  captureException: vi.fn()
}))
vi.mock('@sentry/nextjs', () => ({ captureException }))

import {
  handleApiError,
  toApiError,
  withErrorHandling
} from '@/types/server/error-handler'
import {
  AuthenticationError,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError
} from '@/types/server/errors'
import { logActivity } from '@/lib/activity-log'
import { getConfig } from '@/lib/config'
import { Prisma } from '@/lib/generated/prisma'
import {
  TransactionTimeoutError,
  TransactionConnectionError
} from '@/lib/prisma-transaction'

const ORIGINAL_DSN = process.env.SENTRY_DSN

// The Sentry forward is fire-and-forget via dynamic import — settle it
// before asserting.
const flushSentryImport = () => vi.dynamicImportSettled()

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SENTRY_DSN = 'https://key@sentry.example.com/1'
})

afterEach(() => {
  if (ORIGINAL_DSN === undefined) delete process.env.SENTRY_DSN
  else process.env.SENTRY_DSN = ORIGINAL_DSN
})

describe('handleApiError Sentry forwarding', () => {
  it('captures 500s when SENTRY_DSN is set', async () => {
    const request = new Request('http://localhost:3000/api/cards/123')
    const error = new InternalServerError('db exploded')

    const response = handleApiError(error, undefined, request)
    await flushSentryImport()

    expect(response.status).toBe(500)
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: {
        reqId: 'req-test',
        code: error.code,
        path: '/api/cards/123'
      }
    })
  })

  it('captures the original cause for better grouping', async () => {
    const cause = new Error('boom')

    handleApiError(cause)
    await flushSentryImport()

    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException.mock.calls[0][0]).toBe(cause)
  })

  it('skips a 503 thrown on purpose (no cause)', async () => {
    const response = handleApiError(new ServiceUnavailableError())
    await flushSentryImport()

    expect(response.status).toBe(503)
    expect(captureException).not.toHaveBeenCalled()
  })

  it('skips the maintenance-mode 503', async () => {
    vi.mocked(getConfig).mockReturnValueOnce({
      maintenance: { enabled: true }
    } as never)

    const response = await withErrorHandling(
      async (_request: Request) => new Response('ok')
    )(new Request('http://localhost:3000/api/cards'))
    await flushSentryImport()

    expect(response.status).toBe(503)
    expect((await response.json()).error.message).toMatch(/maintenance/)
    expect(captureException).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a database timeout',
      new TransactionTimeoutError('Transaction timed out', {
        elapsedMs: 130000,
        timeoutMs: 120000
      })
    ],
    [
      'a database outage',
      new TransactionConnectionError('Connection refused', {
        cause: new Error("Can't reach database server")
      })
    ],
    [
      'an upstream timeout',
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError'
      )
    ]
  ])('captures a 503 caused by %s', async (_label, error) => {
    const response = handleApiError(error)
    await flushSentryImport()

    expect(response.status).toBe(503)
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException.mock.calls[0][0]).toBe(error)
  })

  it('maps an outbound fetch timeout to a 503 with a retry hint', async () => {
    const response = handleApiError(
      new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError'
      )
    )
    await flushSentryImport()

    expect(response.status).toBe(503)
    expect((await response.json()).error.message).toMatch(/try again/)
  })

  it('skips 4xx client errors', async () => {
    handleApiError(new NotFoundError())
    handleApiError(new AuthenticationError())
    await flushSentryImport()

    expect(captureException).not.toHaveBeenCalled()
  })

  it('skips capture when SENTRY_DSN is unset', async () => {
    delete process.env.SENTRY_DSN

    const response = handleApiError(new InternalServerError('db exploded'))
    await flushSentryImport()

    expect(response.status).toBe(500)
    expect(captureException).not.toHaveBeenCalled()
  })

  it('returns the error response unchanged when captureException throws', async () => {
    captureException.mockImplementation(() => {
      throw new Error('sentry down')
    })

    const response = handleApiError(new InternalServerError('db exploded'))
    await flushSentryImport()

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body.success).toBe(false)
    expect(body.error.message).toBe('db exploded')
  })

  it('redacts the OTC bearer segment in tags.path for /api/cards/otc/[otc]', async () => {
    const otc = 'a'.repeat(32) // 32-hex bearer credential
    const request = new Request(`http://localhost:3000/api/cards/otc/${otc}`)
    const error = new InternalServerError('db exploded')

    handleApiError(error, undefined, request)
    await flushSentryImport()

    expect(captureException).toHaveBeenCalledTimes(1)
    const [, captureContext] = captureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, unknown> }
    ]
    expect(captureContext.tags.path).toBe('/api/cards/otc/[otc]')
    // The OTC must not appear anywhere in the capture context that goes to
    // Sentry — tags is the only leak channel from this handler.
    expect(JSON.stringify(captureContext)).not.toContain(otc)
  })

  it('redacts the OTC bearer segment for the /activate sub-route', async () => {
    const otc = 'b'.repeat(32)
    const request = new Request(
      `http://localhost:3000/api/cards/otc/${otc}/activate`
    )

    handleApiError(new InternalServerError('db exploded'), undefined, request)
    await flushSentryImport()

    const [, captureContext] = captureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, unknown> }
    ]
    expect(captureContext.tags.path).toBe('/api/cards/otc/[otc]/activate')
    expect(JSON.stringify(captureContext)).not.toContain(otc)
  })

  it('redacts the externalDeviceKey bearer segment for /api/remote-connections/[externalDeviceKey]', async () => {
    const edk = 'super-secret-pairing-key-xyz'
    const request = new Request(
      `http://localhost:3000/api/remote-connections/${edk}`
    )

    handleApiError(new InternalServerError('db exploded'), undefined, request)
    await flushSentryImport()

    const [, captureContext] = captureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, unknown> }
    ]
    // Placeholder matches the Next.js route segment name exactly.
    expect(captureContext.tags.path).toBe(
      '/api/remote-connections/[externalDeviceKey]'
    )
    expect(JSON.stringify(captureContext)).not.toContain(edk)
  })

  it('redacts the externalDeviceKey bearer segment for the /cards sub-route', async () => {
    const edk = 'super-secret-pairing-key-xyz'
    const request = new Request(
      `http://localhost:3000/api/remote-connections/${edk}/cards`
    )

    handleApiError(new InternalServerError('db exploded'), undefined, request)
    await flushSentryImport()

    const [, captureContext] = captureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, unknown> }
    ]
    expect(captureContext.tags.path).toBe(
      '/api/remote-connections/[externalDeviceKey]/cards'
    )
    expect(JSON.stringify(captureContext)).not.toContain(edk)
  })
})

describe('handleApiError ActivityLog pathname redaction', () => {
  // Set Sentry DSN so the same code path executes; we assert on
  // logActivity.fireAndForget below — the Sentry capture happens too, but
  // is mocked separately by the `captureException` stub above.
  const otc = 'a'.repeat(32)

  it('persists the redacted route-pattern to the activity log for /api/cards/otc/[otc]', async () => {
    const request = new Request(`http://localhost:3000/api/cards/otc/${otc}`)

    handleApiError(new InternalServerError('db exploded'), undefined, request)
    await flushSentryImport()

    const fireAndForget = vi.mocked(logActivity.fireAndForget)
    expect(fireAndForget).toHaveBeenCalledTimes(1)
    const input = fireAndForget.mock.calls[0][0]
    expect(input.metadata?.pathname).toBe('/api/cards/otc/[otc]')
    expect(input.message).toContain('/api/cards/otc/[otc]')
    expect(input.message).not.toContain(otc)
    expect(JSON.stringify(input)).not.toContain(otc)
  })

  it('persists the redacted route-pattern to the activity log for /api/remote-connections/[externalDeviceKey]/cards', async () => {
    const edk = 'super-secret-pairing-key-xyz'
    const request = new Request(
      `http://localhost:3000/api/remote-connections/${edk}/cards`
    )

    handleApiError(new InternalServerError('db exploded'), undefined, request)
    await flushSentryImport()

    const fireAndForget = vi.mocked(logActivity.fireAndForget)
    expect(fireAndForget).toHaveBeenCalledTimes(1)
    const input = fireAndForget.mock.calls[0][0]
    expect(input.metadata?.pathname).toBe(
      '/api/remote-connections/[externalDeviceKey]/cards'
    )
    expect(input.message).not.toContain(edk)
    expect(JSON.stringify(input)).not.toContain(edk)
  })
})

describe('toApiError sanitization', () => {
  it('maps Prisma P2002 to 409 without leaking constraint details', async () => {
    const prismaError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`username`)',
      { code: 'P2002', clientVersion: '6.0.0' }
    )

    const response = handleApiError(prismaError)

    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.error.message).toBe('A record with this value already exists')
    expect(JSON.stringify(body)).not.toContain('username')
  })

  it('maps Prisma P2025 to 404', async () => {
    const prismaError = new Prisma.PrismaClientKnownRequestError(
      'An operation failed because it depends on one or more records that were required but not found.',
      { code: 'P2025', clientVersion: '6.0.0' }
    )

    const response = handleApiError(prismaError)

    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body.error.message).toBe('Record not found')
  })

  it('maps an unknown Prisma code to a generic 500', async () => {
    const prismaError = new Prisma.PrismaClientKnownRequestError(
      'Raw query failed. Code: `23505`. Message: `duplicate key value violates unique constraint "Card_uid_key"`',
      { code: 'P2010', clientVersion: '6.0.0' }
    )

    const response = handleApiError(prismaError)

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body.error.message).toBe('Database error')
    expect(JSON.stringify(body)).not.toContain('Card_uid_key')
  })

  it('maps a plain Error to a fixed 500 message (no internals leak)', async () => {
    const response = handleApiError(
      new Error('connect ECONNREFUSED 10.0.0.2:5432')
    )

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body.error.message).toBe('Internal server error')
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED')
  })

  it('keeps the original error as cause for logs/Sentry', () => {
    const cause = new Error('boom internals')
    const apiError = toApiError(cause)

    expect(apiError).toBeInstanceOf(InternalServerError)
    expect(apiError.cause).toBe(cause)
  })

  it('maps TransactionTimeoutError to 503', async () => {
    const error = new TransactionTimeoutError('Transaction timed out', {
      elapsedMs: 130000,
      timeoutMs: 120000
    })

    const response = handleApiError(error)

    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.error.message).toBe('Database operation timed out')
    expect(body.error.details).toBeUndefined()
  })

  it('maps TransactionConnectionError to 503', async () => {
    const error = new TransactionConnectionError('Connection refused', {
      cause: new Error("Can't reach database server")
    })

    const response = handleApiError(error)

    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.error.message).toBe('Database connection failed')
    expect(body.error.details).toBeUndefined()
  })

  it('preserves transaction error cause for Sentry', () => {
    const cause = new Error('Original Prisma error')
    const timeoutError = new TransactionTimeoutError('Timeout', { cause })
    const apiError = toApiError(timeoutError)

    expect(apiError).toBeInstanceOf(ServiceUnavailableError)
    expect((apiError as any).cause).toBe(timeoutError)
  })
})
