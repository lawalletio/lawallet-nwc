import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ServiceUnavailableError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

// Mock dependencies
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn()
}))

vi.mock('@/lib/admin-auth', () => ({
  validateNip98Auth: vi.fn()
}))

vi.mock('@/lib/jwt', () => ({
  validateJwtFromRequest: vi.fn()
}))

// Account resolution (lib/auth/account) is one raw lookup: the linked
// identity first, `User.pubkey` as the fallback. It is answered from these two
// stubs, and the tests mock only the User fallback.
vi.mock('@/lib/prisma', async () => {
  const { accountLookupFrom } = await import('@/tests/helpers/account-lookup')
  const prisma = {
    user: {
      findUnique: vi.fn()
    },
    nostrIdentity: {
      findUnique: vi.fn()
    },
    revokedDeviceToken: {
      findUnique: vi.fn()
    }
  }
  return {
    prisma: { ...prisma, $queryRaw: vi.fn(accountLookupFrom(prisma)) }
  }
})

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

import { checkMaintenance } from '@/lib/middleware/maintenance'
import { getConfig } from '@/lib/config'
import { validateNip98Auth } from '@/lib/admin-auth'
import { validateJwtFromRequest } from '@/lib/jwt'
import { prisma } from '@/lib/prisma'
import { getSettings } from '@/lib/settings'

function mockRequest(url = 'http://localhost:3000/api/test') {
  return new Request(url)
}

beforeEach(() => {
  vi.clearAllMocks()
  // Default: instance is configured (root claimed) so maintenance applies.
  vi.mocked(getSettings).mockResolvedValue({ root: 'rootpubkey' } as any)
})

describe('checkMaintenance', () => {
  it('passes through when maintenance is disabled', async () => {
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: false }
    } as any)

    await expect(checkMaintenance(mockRequest())).resolves.toBeUndefined()
    expect(validateNip98Auth).not.toHaveBeenCalled()
  })

  it('throws ServiceUnavailableError when maintenance is enabled and no auth', async () => {
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    vi.mocked(validateNip98Auth).mockRejectedValue(new Error('no auth'))

    await expect(checkMaintenance(mockRequest())).rejects.toThrow(
      ServiceUnavailableError
    )
    await expect(checkMaintenance(mockRequest())).rejects.toThrow(
      'Service is under maintenance'
    )
  })

  it('allows admin users to bypass maintenance', async () => {
    const pubkey = 'a'.repeat(64)
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    vi.mocked(validateNip98Auth).mockResolvedValue(pubkey)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: Role.ADMIN
    } as any)

    await expect(checkMaintenance(mockRequest())).resolves.toBeUndefined()
  })

  it('blocks non-admin authenticated users during maintenance', async () => {
    const pubkey = 'b'.repeat(64)
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    vi.mocked(validateNip98Auth).mockResolvedValue(pubkey)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: Role.OPERATOR
    } as any)

    await expect(checkMaintenance(mockRequest())).rejects.toThrow(
      ServiceUnavailableError
    )
  })

  it('blocks users with no DB record during maintenance', async () => {
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    vi.mocked(validateNip98Auth).mockResolvedValue('c'.repeat(64))
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null)

    await expect(checkMaintenance(mockRequest())).rejects.toThrow(
      ServiceUnavailableError
    )
  })

  it('skips maintenance until a root admin is configured (no first-run lockout)', async () => {
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    // Unconfigured instance — `root` setting absent.
    vi.mocked(getSettings).mockResolvedValue({} as any)
    vi.mocked(validateNip98Auth).mockRejectedValue(new Error('no auth'))

    // The setup/login flow must stay reachable so the operator can claim root.
    await expect(checkMaintenance(mockRequest())).resolves.toBeUndefined()
    expect(validateNip98Auth).not.toHaveBeenCalled()
  })

  it('allows a root pubkey with no User row to bypass maintenance (settings.root fallback)', async () => {
    const pubkey = 'd'.repeat(64)
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: true }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({ root: pubkey } as any)
    vi.mocked(validateNip98Auth).mockResolvedValue(pubkey)
    vi.mocked(prisma.nostrIdentity.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null)

    await expect(checkMaintenance(mockRequest())).resolves.toBeUndefined()
  })

  describe('admin bypass with a Bearer JWT', () => {
    const pubkey = 'e'.repeat(64)

    function bearer(claims: Record<string, unknown>, dbRole: Role) {
      vi.mocked(getConfig).mockReturnValue({
        maintenance: { enabled: true },
        jwt: { enabled: true, secret: 'a'.repeat(32) }
      } as any)
      vi.mocked(getSettings).mockResolvedValue({
        root: 'rootpubkey',
        endpoint: 'https://app.example.com'
      } as any)
      vi.mocked(validateNip98Auth).mockRejectedValue(new Error('no auth'))
      vi.mocked(validateJwtFromRequest).mockResolvedValue({
        payload: { pubkey, role: Role.ADMIN, ...claims }
      } as any)
      vi.mocked(prisma.nostrIdentity.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        id: 'user-1',
        pubkey,
        role: dbRole
      } as any)
      vi.mocked(prisma.revokedDeviceToken.findUnique).mockResolvedValue(null)
      return new Request('http://localhost:3000/api/test', {
        headers: { authorization: 'Bearer some-jwt' }
      })
    }

    const deviceClaims = {
      kind: 'device',
      apiUrl: 'https://app.example.com',
      jti: 'jti-1',
      issuer: pubkey,
      scopes: ['cards:read']
    }

    it('lets an admin session through', async () => {
      await expect(
        checkMaintenance(bearer({}, Role.ADMIN))
      ).resolves.toBeUndefined()
    })

    it('blocks a session whose admin was demoted since it was signed', async () => {
      await expect(checkMaintenance(bearer({}, Role.USER))).rejects.toThrow(
        ServiceUnavailableError
      )
    })

    it('lets an admin device token through while it is valid', async () => {
      await expect(
        checkMaintenance(bearer(deviceClaims, Role.ADMIN))
      ).resolves.toBeUndefined()
    })

    it('blocks a revoked admin device token', async () => {
      const request = bearer(deviceClaims, Role.ADMIN)
      vi.mocked(prisma.revokedDeviceToken.findUnique).mockResolvedValue({
        jti: 'jti-1'
      } as any)

      await expect(checkMaintenance(request)).rejects.toThrow(
        ServiceUnavailableError
      )
    })

    it('blocks an admin device token minted without a jti', async () => {
      await expect(
        checkMaintenance(
          bearer({ ...deviceClaims, jti: undefined }, Role.ADMIN)
        )
      ).rejects.toThrow(ServiceUnavailableError)
    })
  })
})
