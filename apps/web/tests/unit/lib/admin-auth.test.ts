import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AuthenticationError } from '@/types/server/errors'

// Mock dependencies
vi.mock('@/lib/nip98', () => ({
  validateNip98: vi.fn()
}))

import { validateNip98Auth } from '@/lib/admin-auth'
import { validateNip98 } from '@/lib/nip98'
import { publicUrlNotConfigured } from '@/lib/public-url-utils'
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

  it('keeps an outage or a missing public address a 503', async () => {
    vi.mocked(validateNip98).mockRejectedValue(publicUrlNotConfigured())
    await expect(validateNip98Auth(mockRequest())).rejects.toMatchObject({
      statusCode: 503,
      code: 'PUBLIC_URL_NOT_CONFIGURED'
    })
  })

  it('throws AuthenticationError on nip98 failure', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('bad event'))
    await expect(validateNip98Auth(mockRequest())).rejects.toThrow(
      AuthenticationError
    )
  })
})
