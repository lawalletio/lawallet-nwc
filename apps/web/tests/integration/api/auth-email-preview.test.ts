import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { auth: {} }
}))
vi.mock('@/lib/nostr/profile-cache', () => ({ resolveProfiles: vi.fn() }))
vi.mock('@/lib/auth/email-login', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth/email-login')>()),
  assertEmailLoginEnabled: vi.fn(),
  peekEmailLoginToken: vi.fn(async () => ({ email: 'alice@example.com' })),
  findUserByEmail: vi.fn()
}))

import { POST } from '@/app/api/auth/email/preview/route'
import { findUserByEmail } from '@/lib/auth/email-login'
import { resolveProfiles } from '@/lib/nostr/profile-cache'

const pubkey = 'a'.repeat(64)

const preview = async () => {
  const res = await POST(
    createNextRequest('/api/auth/email/preview', {
      method: 'POST',
      body: { token: 'A'.repeat(43) }
    })
  )
  expect(res.status).toBe(200)
  return res.json()
}

beforeEach(() => {
  vi.mocked(resolveProfiles).mockReset()
  vi.mocked(findUserByEmail).mockResolvedValue({ id: 'u1', pubkey } as never)
})

describe('POST /api/auth/email/preview', () => {
  it('announces a new account for an email nobody holds', async () => {
    vi.mocked(findUserByEmail).mockResolvedValue(null as never)

    expect(await preview()).toEqual({
      isNew: true,
      email: 'a•••e@example.com',
      pubkey: null,
      displayName: null,
      picture: null
    })
  })

  it('still names the account while the relays do not answer', async () => {
    vi.mocked(resolveProfiles).mockRejectedValue(new Error('relay down'))

    expect(await preview()).toMatchObject({
      isNew: false,
      pubkey,
      displayName: null
    })
  })

  it('asks the relays again only when the nameless profile is not fresh', async () => {
    const nameless = (fetchedAt: number) =>
      vi
        .mocked(resolveProfiles)
        .mockReset()
        .mockResolvedValue([{ pubkey, fetchedAt }] as never)

    nameless(Date.now())
    await preview()
    expect(resolveProfiles).toHaveBeenCalledTimes(1)

    nameless(Date.now() - 120_000)
    await preview()
    expect(resolveProfiles).toHaveBeenCalledTimes(2)
  })
})
