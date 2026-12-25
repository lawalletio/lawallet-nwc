import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { Role } from '@/lib/auth/permissions'
import { AuthorizationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn,
  getCurrentReqId: () => 'test-req'
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { sensitive: { maxRequests: 5, maxRequestsAuth: 20 } }
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithRole: vi.fn()
}))

vi.mock('@/lib/auth/device-token', () => ({
  revokeDeviceToken: vi.fn()
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: { USER_DEVICE_TOKEN_REVOKED: 'user.device_token_revoked' },
  logActivity: { fireAndForget: vi.fn() }
}))

import { POST } from '@/app/api/auth/qr-jwt/revoke/route'
import { authenticateWithRole } from '@/lib/auth/unified-auth'
import { revokeDeviceToken } from '@/lib/auth/device-token'

const ADMIN_PUBKEY = 'a'.repeat(64)
const JTI = '3f2b1c9e-8a47-4d5e-9b61-0c2d4e6f8a10'

function revoke(body: unknown) {
  return POST(
    createNextRequest('/api/auth/qr-jwt/revoke', {
      method: 'POST',
      headers: { authorization: 'Bearer admin-jwt' },
      body
    })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(authenticateWithRole).mockResolvedValue({
    pubkey: ADMIN_PUBKEY,
    role: Role.ADMIN,
    method: 'jwt'
  } as any)
})

describe('POST /api/auth/qr-jwt/revoke', () => {
  it('revokes the token id on behalf of the admin', async () => {
    const body: any = await assertResponse(await revoke({ jti: JTI }), 200)

    expect(body).toEqual({ revoked: true, jti: JTI })
    expect(authenticateWithRole).toHaveBeenCalledWith(
      expect.anything(),
      Role.ADMIN
    )
    expect(revokeDeviceToken).toHaveBeenCalledWith(JTI, ADMIN_PUBKEY)
  })

  it('revokes the minted lowercase id when it is typed in uppercase', async () => {
    const typed = `  ${JTI.toUpperCase()} `
    const body: any = await assertResponse(await revoke({ jti: typed }), 200)

    expect(body).toEqual({ revoked: true, jti: JTI })
    expect(revokeDeviceToken).toHaveBeenCalledWith(JTI, ADMIN_PUBKEY)
  })

  it('revokes nothing for a caller below ADMIN', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthorizationError('Not authorized to access this resource')
    )

    expect((await revoke({ jti: JTI })).status).toBe(403)
    expect(revokeDeviceToken).not.toHaveBeenCalled()
  })

  it.each([{}, { jti: 'not-a-uuid' }, { jti: 42 }])(
    'rejects a malformed body %o',
    async body => {
      expect((await revoke(body)).status).toBe(400)
      expect(revokeDeviceToken).not.toHaveBeenCalled()
    }
  )
})
