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
vi.mock('@/lib/proxy/config', () => ({ getProxySettlementConfig: vi.fn() }))
vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: vi.fn() }
}))

import { GET } from '@/app/api/settings/lud16-proxy/payments/route'
import { POST } from '@/app/api/settings/lud16-proxy/payments/[id]/retry/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { getProxySettlementConfig } from '@/lib/proxy/config'
import { logActivity } from '@/lib/activity-log'

const LIST = '/api/settings/lud16-proxy/payments'
const RETRY = `${LIST}/pay-1/retry`

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(authenticateWithPermission)
    .mockReset()
    .mockResolvedValue({ pubkey: 'admin-pubkey' } as never)
  vi.mocked(getProxySettlementConfig)
    .mockReset()
    .mockResolvedValue({ connectionString: 'nwc' } as never)
  vi.mocked(logActivity.fireAndForget).mockClear()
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
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'proxy.forward_retry_requested',
        level: 'WARN',
        metadata: {
          proxyPaymentId: 'pay-1',
          expired: true,
          requestedBy: 'admin-pubkey'
        }
      })
    )
  })

  it('retries an open payment without touching what the payer paid', async () => {
    vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
      count: 1
    })

    const res = await POST(
      createNextRequest(RETRY, { method: 'POST' }),
      createParamsPromise({ id: 'pay-1' })
    )

    expect(res.status).toBe(200)
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledOnce()
    const [{ data }] = vi.mocked(prismaMock.proxyPayment.updateMany).mock
      .calls[0]
    expect(data).not.toHaveProperty('status')
    expect(data).not.toHaveProperty('sourcePaidAt')
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'proxy.forward_retry_requested',
        level: 'INFO',
        metadata: expect.objectContaining({ expired: false })
      })
    )
  })

  it.each([
    ['is not set', () => Promise.resolve(null)],
    ['cannot be read', () => Promise.reject(new Error('wrong vault key'))]
  ])('leaves the payment alone when the credential %s', async (_case, read) => {
    vi.mocked(getProxySettlementConfig).mockImplementation(read)

    const res = await POST(
      createNextRequest(RETRY, { method: 'POST' }),
      createParamsPromise({ id: 'pay-1' })
    )

    expect(res.status).toBe(409)
    expect(prismaMock.proxyPayment.updateMany).not.toHaveBeenCalled()
    expect(logActivity.fireAndForget).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'proxy.forward_retry_requested' })
    )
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
