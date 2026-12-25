import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxJsonSize: 1024 }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn()
  })),
  withRequestLogging: (fn: any) => fn
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/app/api/lud16/[username]/cb/actions/pay', () => ({
  default: vi.fn()
}))
vi.mock('@/app/api/lud16/[username]/cb/actions/voucher', () => ({
  default: vi.fn()
}))

import { POST } from '@/app/api/lud16/[username]/cb/route'
import voucher from '@/app/api/lud16/[username]/cb/actions/voucher'

const post = (body: unknown) =>
  POST(
    createNextRequest('/api/lud16/alice/cb', { method: 'POST', body }),
    createParamsPromise({ username: 'alice' })
  )

describe('POST {lud16 callback} body size', () => {
  beforeEach(() => {
    vi.mocked(voucher).mockReset()
  })

  it('answers 413 to a body over the JSON limit without dispatching it', async () => {
    const res = await post({ action: 'voucher', padding: 'x'.repeat(2048) })

    expect(res.status).toBe(413)
    expect(voucher).not.toHaveBeenCalled()
  })

  it('still hands a body within the limit to its action, unread', async () => {
    vi.mocked(voucher).mockImplementation(async req =>
      NextResponse.json(await req.json())
    )

    const res = await post({ action: 'voucher', nonce: 'n' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ action: 'voucher', nonce: 'n' })
    expect(voucher).toHaveBeenCalledWith(expect.anything(), 'alice')
  })
})
