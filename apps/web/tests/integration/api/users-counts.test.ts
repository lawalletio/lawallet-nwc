import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { Permission } from '@/lib/auth/permissions'
import { AuthorizationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

import { GET } from '@/app/api/users/counts/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/users/counts', () => {
  it('returns the totals as numbers from a single query', async () => {
    // Postgres count(*) comes back as bigint; the route must coerce it.
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([
      {
        total: BigInt(12),
        admins: BigInt(2),
        withAddress: BigInt(9),
        withNwc: BigInt(7)
      }
    ])

    const body = await assertResponse(
      await GET(createNextRequest('/api/users/counts')),
      200
    )

    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.USERS_READ
    )
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(body).toEqual({ total: 12, admins: 2, withAddress: 9, withNwc: 7 })
  })

  it('refuses a caller without the users permission', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    await assertResponse(await GET(createNextRequest('/api/users/counts')), 403)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})
