import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthenticationError, NotFoundError } from '@/types/server/errors'

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))

import { requireUserId } from '@/lib/auth/account'
import { authenticate } from '@/lib/auth/unified-auth'

const request = new Request('http://localhost/api/anything')

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  } as never)
})

describe('requireUserId', () => {
  it('returns the id of the account the pubkey is linked to', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      user: { id: 'user-1', pubkey: 'a'.repeat(64), role: 'USER' }
    } as never)
    await expect(requireUserId(request)).resolves.toBe('user-1')
    // No options: a device token must not start passing for an account route.
    expect(authenticate).toHaveBeenCalledWith(request)
  })

  it('answers 404 when the caller has no account', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)
    await expect(requireUserId(request)).rejects.toBeInstanceOf(NotFoundError)
  })

  it('lets the authentication failure through untouched', async () => {
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('No auth')
    )
    await expect(requireUserId(request)).rejects.toBeInstanceOf(
      AuthenticationError
    )
    expect(prismaMock.nostrIdentity.findUnique).not.toHaveBeenCalled()
  })
})
