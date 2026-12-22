import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'

const { probe, rateLimit } = vi.hoisted(() => ({
  probe: vi.fn(),
  rateLimit: vi.fn()
}))

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    isProduction: false,
    logging: { level: 'silent', pretty: false },
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1024 * 1024, maxJsonSize: 1024 * 1024 }
  }))
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(async () => ({ pubkey: 'caller-pubkey' }))
}))
vi.mock('@/lib/lnurl-probe', () => ({
  probeLightningAddressCapabilities: probe
}))
vi.mock('@/lib/middleware/rate-limit', async importActual => ({
  ...(await importActual<typeof import('@/lib/middleware/rate-limit')>()),
  rateLimit
}))

import { POST } from '@/app/api/wallet/addresses/alias-probe/route'
import { TooManyRequestsError } from '@/types/server/errors'

const call = () =>
  POST(
    createNextRequest('/api/wallet/addresses/alias-probe', {
      method: 'POST',
      body: { address: 'victim@example.com' }
    })
  )

beforeEach(() => {
  vi.clearAllMocks()
  probe.mockResolvedValue({ canSave: true, checks: {} })
})

// A probe mints a real invoice on the target's wallet, and to an address on
// this instance it is a signed self-call the callback's own limiter skips.
describe('POST /api/wallet/addresses/alias-probe', () => {
  // Keyed on the caller's IP: a budget per pubkey is unlimited, since any
  // freshly minted NIP-98 key authenticates here.
  it('spends a per-IP budget before probing', async () => {
    expect((await call()).status).toBe(200)

    const [, options] = rateLimit.mock.calls[0]
    expect(options).toMatchObject({ bucket: 'lnurlProbe', maxRequests: 60 })
    expect(options.identifier).toBeUndefined()
  })

  it('does not probe once the budget is spent', async () => {
    rateLimit.mockRejectedValue(new TooManyRequestsError('Too many requests'))

    expect((await call()).status).toBe(429)
    expect(probe).not.toHaveBeenCalled()
  })
})
