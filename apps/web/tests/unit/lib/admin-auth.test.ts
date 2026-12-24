import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Role } from '@/lib/auth/permissions'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'

// Mock dependencies
vi.mock('@/lib/nip98', () => ({
  validateNip98: vi.fn()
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
    }
  }
  return {
    prisma: { ...prisma, $queryRaw: vi.fn(accountLookupFrom(prisma)) }
  }
})

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

import {
  validateNip98Auth,
  validateRoleAuth,
  validateAdminAuth
} from '@/lib/admin-auth'
import { validateNip98 } from '@/lib/nip98'
import { prisma } from '@/lib/prisma'
import { getSettings } from '@/lib/settings'

const PUBKEY = 'a'.repeat(64)

beforeEach(() => {
  vi.clearAllMocks()
})

function mockRequest(url = 'http://localhost:3000/api/admin/test') {
  return new Request(url, {
    method: 'GET',
    headers: { Authorization: 'Nostr dGVzdA==' }
  })
}

describe('validateNip98Auth', () => {
  it('returns pubkey on success', async () => {
    vi.mocked(validateNip98).mockResolvedValue({
      pubkey: PUBKEY,
      event: {} as any
    })
    const result = await validateNip98Auth(mockRequest())
    expect(result).toBe(PUBKEY)
  })

  it('throws AuthenticationError on nip98 failure', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('bad event'))
    await expect(validateNip98Auth(mockRequest())).rejects.toThrow(
      AuthenticationError
    )
  })
})

describe('validateRoleAuth', () => {
  beforeEach(() => {
    vi.mocked(validateNip98).mockResolvedValue({
      pubkey: PUBKEY,
      event: {} as any
    })
  })

  it('passes when user has sufficient role from DB', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'ADMIN'
    } as any)
    vi.mocked(getSettings).mockResolvedValue({})

    const result = await validateRoleAuth(mockRequest(), Role.ADMIN)
    expect(result).toBe(PUBKEY)
  })

  it('throws AuthorizationError when user role is insufficient', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'USER'
    } as any)
    vi.mocked(getSettings).mockResolvedValue({ root: 'different_pubkey' })

    await expect(validateRoleAuth(mockRequest(), Role.ADMIN)).rejects.toThrow(
      AuthorizationError
    )
  })

  it('falls back to Settings root for ADMIN role', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'USER'
    } as any)
    vi.mocked(getSettings).mockResolvedValue({ root: PUBKEY })

    const result = await validateRoleAuth(mockRequest(), Role.ADMIN)
    expect(result).toBe(PUBKEY)
  })

  it('handles user not found in DB (fallback to settings)', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null)
    vi.mocked(getSettings).mockResolvedValue({ root: PUBKEY })

    const result = await validateRoleAuth(mockRequest(), Role.ADMIN)
    expect(result).toBe(PUBKEY)
  })

  it('returns USER role when not in DB and not root', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null)
    vi.mocked(getSettings).mockResolvedValue({ root: 'different' })

    await expect(validateRoleAuth(mockRequest(), Role.VIEWER)).rejects.toThrow(
      AuthorizationError
    )
  })
})

describe('validateAdminAuth', () => {
  it('delegates to validateRoleAuth with ADMIN', async () => {
    vi.mocked(validateNip98).mockResolvedValue({
      pubkey: PUBKEY,
      event: {} as any
    })
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'ADMIN'
    } as any)
    vi.mocked(getSettings).mockResolvedValue({})

    const result = await validateAdminAuth(mockRequest())
    expect(result).toBe(PUBKEY)
  })
})
