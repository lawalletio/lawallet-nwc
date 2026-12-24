import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthorizationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1_048_576, maxJsonSize: 1_048_576 }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))
vi.mock('next/server', async importActual => ({
  ...(await importActual<typeof import('next/server')>()),
  after: vi.fn()
}))
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))
vi.mock('@/lib/proxy/reconcile', () => ({ reconcileProxyPayments: vi.fn() }))

import { GET } from '@/app/api/settings/lud16-proxy/payments/route'
import { POST } from '@/app/api/settings/lud16-proxy/payments/[id]/retry/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'

const LIST = '/api/settings/lud16-proxy/payments'
const RETRY = `${LIST}/pay-1/retry`

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(authenticateWithPermission).mockReset()
})

describe('GET /api/settings/lud16-proxy/payments', () => {
  it('lists for a caller with settings:read', async () => {
    vi.mocked(prismaMock.proxyPayment.findMany).mockResolvedValue([])

    const res = await GET(createNextRequest(LIST))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ payments: [] })
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_READ
    )
  })

  it('refuses a caller without it before reading any payment', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await GET(createNextRequest(LIST))

    expect(res.status).toBe(403)
    expect(prismaMock.proxyPayment.findMany).not.toHaveBeenCalled()
  })
})

describe('POST /api/settings/lud16-proxy/payments/[id]/retry', () => {
  it('requires settings:write, then answers 404 for an unknown payment', async () => {
    vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
      count: 0
    })
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(null)

    const res = await POST(
      createNextRequest(RETRY, { method: 'POST' }),
      createParamsPromise({ id: 'pay-1' })
    )

    expect(res.status).toBe(404)
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_WRITE
    )
  })

  it('has the wallet asked again about an expired payment', async () => {
    vi.mocked(prismaMock.proxyPayment.updateMany)
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })

    const res = await POST(
      createNextRequest(RETRY, { method: 'POST' }),
      createParamsPromise({ id: 'pay-1' })
    )

    expect(res.status).toBe(200)
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: 'pay-1', status: 'EXPIRED' }),
      data: expect.objectContaining({ status: 'PENDING_INBOUND' })
    })
  })

  it('refuses a caller without it before touching the payment', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await POST(
      createNextRequest(RETRY, { method: 'POST' }),
      createParamsPromise({ id: 'pay-1' })
    )

    expect(res.status).toBe(403)
    expect(prismaMock.proxyPayment.updateMany).not.toHaveBeenCalled()
  })
})
