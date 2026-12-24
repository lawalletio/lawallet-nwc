import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxJsonSize: 1024 }
  }))
}))

const noopLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn()
}))

vi.mock('@/lib/logger', () => ({
  logger: noopLogger,
  createLogger: vi.fn(() => noopLogger),
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/dev/coupon-service', () => ({ devRefresh: vi.fn() }))

import { POST } from '@/app/api/dev/coupons/refresh/route'
import { devRefresh } from '@/lib/dev/coupon-service'

const refresh = (body: unknown) =>
  POST(
    createNextRequest('/api/dev/coupons/refresh', {
      method: 'POST',
      headers: { 'idempotency-key': 'key-1' },
      body
    })
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ENABLE_DEV_ROUTES', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/dev/coupons/refresh', () => {
  it('burns the nonce and returns its replacement', async () => {
    vi.mocked(devRefresh).mockReturnValue({
      ok: true,
      replayed: false,
      response: { nonce: 'next' }
    } as never)

    const res = await refresh({ nonce: 'current' })

    expect(res.status).toBe(201)
    expect(devRefresh).toHaveBeenCalledWith('current', 'key-1')
  })

  it('answers 413 to a body over the JSON limit', async () => {
    const res = await refresh({ nonce: 'current', padding: 'x'.repeat(2048) })

    expect(res.status).toBe(413)
    expect(devRefresh).not.toHaveBeenCalled()
  })

  it('stays hidden when dev routes are not enabled', async () => {
    vi.stubEnv('ENABLE_DEV_ROUTES', 'false')

    expect((await refresh({ nonce: 'current' })).status).toBe(404)
  })
})
