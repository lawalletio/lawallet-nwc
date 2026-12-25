import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createNextRequest as baseRequest,
  assertResponse
} from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { stubFetch } from '@/tests/helpers/stub-fetch'

// Mock dependencies
// The LNURL SSRF guard resolves hosts before fetching; keep tests off real DNS.
vi.mock('node:dns/promises', () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  return { lookup, default: { lookup } }
})
// The probe's requests leave on a pinned socket; answer them from `fetch`.
vi.mock('node:https', async importOriginal =>
  (await import('@/tests/helpers/https-from-fetch')).httpsFromFetchStub(
    importOriginal
  )
)

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 }
  })),
  resetConfig: vi.fn()
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { auth: {}, cardScan: {}, sensitive: {}, default: {} }
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/nip98', () => ({ validateNip98: vi.fn() }))

// The real gate, wrapped so a test can read which permission a handler asked for.
vi.mock('@/lib/auth/unified-auth', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/lib/auth/unified-auth')>()
  return {
    ...actual,
    authenticateWithPermission: vi.fn(actual.authenticateWithPermission)
  }
})

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(),
  invalidateHotSettingsCache: vi.fn()
}))

const listenerState = vi.hoisted(() => ({
  enabled: false,
  url: null as string | null,
  secret: null as string | null,
  urlSource: 'none' as 'settings' | 'env' | 'none',
  secretSource: 'none' as 'settings' | 'env' | 'none'
}))

// Plain function (not vi.fn) so the blanket `vi.resetAllMocks()` in
// beforeEach can't strip its implementation.
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: async () => ({
    enabled: listenerState.enabled,
    url: listenerState.url,
    secret: listenerState.secret,
    requestTimeoutMs: 10000,
    urlSource: listenerState.urlSource,
    secretSource: listenerState.secretSource,
    enabledSource: 'settings'
  })
}))

import { GET, POST } from '@/app/api/settings/route'
import { validateNip98 } from '@/lib/nip98'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { getSettings, invalidateHotSettingsCache } from '@/lib/settings'
import { getConfig } from '@/lib/config'

const mockPubkey = 'a'.repeat(64)

// Every request carries a NIP-98 header; the mocked verifier decides who
// signed it (or rejects it, for the unauthenticated cases).
const createNextRequest: typeof baseRequest = (url, options = {}) =>
  baseRequest(url, {
    ...options,
    headers: { authorization: 'Nostr signed-event', ...options.headers }
  })

beforeEach(() => {
  vi.resetAllMocks()
})

describe('GET /api/settings', () => {
  it('returns full settings when authenticated as root', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'test.com',
      endpoint: 'app'
    })

    const req = createNextRequest('/api/settings')
    const res = await GET(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({
      root: mockPubkey,
      domain: 'test.com',
      endpoint: 'app',
      hasRoot: true,
      // Computed NWC-listener keys (full response only)
      listener_enabled: 'false',
      listener_url_source: 'none',
      listener_secret_source: 'none',
      listener_url_effective: '',
      public_url: '',
      listener_secret_configured: 'false',
      // Computed email keys (presence flags only, never secret values)
      smtp_password_configured: 'false',
      ses_secret_access_key_configured: 'false',
      resend_api_key_configured: 'false',
      email_configured: 'false',
      key_vault_configured: 'false'
    })
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_READ
    )
  })

  it('never returns listener_auth_secret — only its presence flag', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'test.com',
      endpoint: 'app',
      listener_auth_secret: 'super-secret-value-that-must-not-leak'
    })

    const req = createNextRequest('/api/settings')
    const res = await GET(req)
    const body: any = await assertResponse(res, 200)

    expect(body.listener_secret_configured).toBe('true')
    expect(body.listener_auth_secret).toBeUndefined()
    // Defense in depth: the secret string appears nowhere in the payload.
    expect(JSON.stringify(body)).not.toContain(
      'super-secret-value-that-must-not-leak'
    )
  })

  it('never returns email provider secrets — only presence flags', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      smtp_host: 'smtp.test',
      smtp_password: 'smtp-secret-leak',
      ses_secret_access_key: 'ses-secret-leak',
      resend_api_key: 're_secret-leak'
    })

    const res = await GET(createNextRequest('/api/settings'))
    const body: any = await assertResponse(res, 200)

    expect(body.smtp_host).toBe('smtp.test')
    expect(body.smtp_password_configured).toBe('true')
    expect(body.ses_secret_access_key_configured).toBe('true')
    expect(body.resend_api_key_configured).toBe('true')
    expect(JSON.stringify(body)).not.toMatch(/secret-leak/)
  })

  it('returns minimal settings when not authenticated', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'test.com',
      endpoint: 'app'
    })

    const req = createNextRequest('/api/settings')
    const res = await GET(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({
      domain: 'test.com',
      endpoint: 'app',
      hasRoot: true
    })
  })

  it('returns minimal settings when authenticated as non-root', async () => {
    const otherPubkey = 'b'.repeat(64)
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: otherPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'test.com',
      endpoint: 'app'
    })

    const req = createNextRequest('/api/settings')
    const res = await GET(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({
      domain: 'test.com',
      endpoint: 'app',
      hasRoot: true
    })
  })

  it('omits endpoint when it is not configured', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com'
    })

    const req = createNextRequest('/api/settings')
    const res = await GET(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({
      domain: 'test.com',
      hasRoot: false
    })
  })
})

describe('POST /api/settings', () => {
  it('updates settings when authenticated as root', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'new.com' }
    })
    const res = await POST(req)
    const body = await assertResponse(res, 200)

    // domain + domain_verified + the endpoint defaulted from the domain
    expect(body).toEqual({ message: 'Settings updated successfully', count: 3 })
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'domain' },
      update: { value: 'new.com' },
      create: { name: 'domain', value: 'new.com' }
    })
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'domain_verified' },
      update: { value: 'false' },
      create: { name: 'domain_verified', value: 'false' }
    })
    expect(invalidateHotSettingsCache).toHaveBeenCalledOnce()
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_WRITE
    )
  })

  it('answers 401 to a write with no Authorization header', async () => {
    const res = await POST(
      baseRequest('/api/settings', {
        method: 'POST',
        body: { domain: 'new.com' }
      })
    )

    expect(res.status).toBe(401)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('rejects non-root user', async () => {
    const otherPubkey = 'b'.repeat(64)
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: otherPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'new.com' }
    })
    const res = await POST(req)

    expect(res.status).toBe(403)
  })

  it('rejects invalid setting names', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { 'INVALID KEY!': 'value' }
    })
    const res = await POST(req)

    expect(res.status).toBe(400)
  })

  it('handles multiple settings at once', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'new.com', endpoint: 'app' }
    })
    const res = await POST(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ message: 'Settings updated successfully', count: 3 })
    expect(prismaMock.settings.upsert).toHaveBeenCalledTimes(3)
  })

  it('defaults a blank endpoint to https://<domain> when saving the domain', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'Example.com' }
    })
    await assertResponse(await POST(req), 200)

    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'endpoint' },
      update: { value: 'https://example.com' },
      create: { name: 'endpoint', value: 'https://example.com' }
    })
  })

  // The stored endpoint outranks PUBLIC_URL, so writing the default would move
  // sign-in and emailed links to a host the operator did not choose.
  it('does not default the endpoint when PUBLIC_URL says where the instance runs', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://app.example.com')
    try {
      vi.mocked(validateNip98).mockResolvedValue({
        pubkey: mockPubkey
      } as never)
      vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
      vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

      // The first-run wizard: a domain, and the endpoint left blank.
      const req = createNextRequest('/api/settings', {
        method: 'POST',
        body: { domain: 'example.com', endpoint: '' }
      })
      await assertResponse(await POST(req), 200)

      expect(prismaMock.settings.upsert).not.toHaveBeenCalledWith(
        expect.objectContaining({
          create: { name: 'endpoint', value: 'https://example.com' }
        })
      )

      // The domain wizard suggests this one instead of the domain.
      const settings: any = await assertResponse(
        await GET(createNextRequest('/api/settings')),
        200
      )
      expect(settings.public_url).toBe('https://app.example.com')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('refills the endpoint when it is cleared', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'example.com',
      endpoint: 'https://app.example.com'
    })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { endpoint: '  ' }
    })
    await assertResponse(await POST(req), 200)

    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'endpoint' },
      update: { value: 'https://example.com' },
      create: { name: 'endpoint', value: 'https://example.com' }
    })
  })

  it('leaves an explicit endpoint alone', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'example.com', endpoint: 'https://app.example.com' }
    })
    await assertResponse(await POST(req), 200)

    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'endpoint' },
      update: { value: 'https://app.example.com' },
      create: { name: 'endpoint', value: 'https://app.example.com' }
    })
  })

  it('does not touch the endpoint on an unrelated settings save', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      domain: 'example.com',
      endpoint: ''
    })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { smtp_host: 'mail.example.com' }
    })
    await assertResponse(await POST(req), 200)

    expect(prismaMock.settings.upsert).toHaveBeenCalledTimes(1)
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'smtp_host' },
      update: { value: 'mail.example.com' },
      create: { name: 'smtp_host', value: 'mail.example.com' }
    })
  })

  it('resets domain verification when the endpoint changes', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { endpoint: 'wallet' }
    })
    const res = await POST(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ message: 'Settings updated successfully', count: 2 })
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'endpoint' },
      update: { value: 'wallet' },
      create: { name: 'endpoint', value: 'wallet' }
    })
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'domain_verified' },
      update: { value: 'false' },
      create: { name: 'domain_verified', value: 'false' }
    })
  })

  it('does not allow clients to set domain verification directly', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain_verified: 'true' }
    })
    const res = await POST(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ message: 'Settings updated successfully', count: 0 })
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated request', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))

    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { domain: 'new.com' }
    })
    const res = await POST(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })

  describe('paid registration precondition', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('rejects when enabling paid registration with an empty LN address', async () => {
      vi.mocked(validateNip98).mockResolvedValue({
        pubkey: mockPubkey
      } as never)
      vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })

      const req = createNextRequest('/api/settings', {
        method: 'POST',
        body: {
          registration_ln_enabled: 'true',
          registration_ln_address: '',
          registration_price: '21'
        }
      })
      const res = await POST(req)

      expect(res.status).toBe(400)
      expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
    })

    it('rejects when the configured LN address does not expose LUD-21 verify', async () => {
      vi.mocked(validateNip98).mockResolvedValue({
        pubkey: mockPubkey
      } as never)
      vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
      stubFetch(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('/.well-known/lnurlp/')) {
          return {
            ok: true,
            json: async () => ({
              tag: 'payRequest',
              callback: 'https://provider.com/cb',
              minSendable: 1000,
              maxSendable: 1_000_000_000
            })
          } as any
        }
        return {
          ok: true,
          json: async () => ({ pr: 'lnbc...' }) // no verify
        } as any
      }) as any

      const req = createNextRequest('/api/settings', {
        method: 'POST',
        body: {
          registration_ln_enabled: 'true',
          registration_ln_address: 'admin@provider.com',
          registration_price: '21'
        }
      })
      const res = await POST(req)

      expect(res.status).toBe(400)
      const body: any = await res.json()
      expect(body.error.message).toMatch(/LUD-21/)
      expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
    })

    it('accepts when the configured LN address supports LUD-21 verify', async () => {
      vi.mocked(validateNip98).mockResolvedValue({
        pubkey: mockPubkey
      } as never)
      vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
      vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)
      stubFetch(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('/.well-known/lnurlp/')) {
          return {
            ok: true,
            json: async () => ({
              tag: 'payRequest',
              callback: 'https://provider.com/cb',
              minSendable: 1000,
              maxSendable: 1_000_000_000
            })
          } as any
        }
        return {
          ok: true,
          json: async () => ({
            pr: 'lnbc...',
            verify: 'https://provider.com/verify/xyz'
          })
        } as any
      }) as any

      const req = createNextRequest('/api/settings', {
        method: 'POST',
        body: {
          registration_ln_enabled: 'true',
          registration_ln_address: 'admin@provider.com',
          registration_price: '21'
        }
      })
      const res = await POST(req)

      await assertResponse(res, 200)
      expect(prismaMock.settings.upsert).toHaveBeenCalled()
    })

    it('does not probe when only non-registration settings change', async () => {
      vi.mocked(validateNip98).mockResolvedValue({
        pubkey: mockPubkey
      } as never)
      vi.mocked(getSettings).mockResolvedValue({
        root: mockPubkey,
        registration_ln_enabled: 'false'
      })
      vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)
      const fetchSpy = stubFetch()

      const req = createNextRequest('/api/settings', {
        method: 'POST',
        body: { domain: 'new.com' }
      })
      const res = await POST(req)

      await assertResponse(res, 200)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })
})

describe('NWC listener settings', () => {
  const authAsRoot = () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)
  }

  it('GET (full) includes the computed listener keys', async () => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    listenerState.enabled = true
    listenerState.url = 'http://listener.test:4100'
    listenerState.urlSource = 'env'
    listenerState.secretSource = 'env'

    const req = createNextRequest('/api/settings')
    const body: any = await assertResponse(await GET(req), 200)

    expect(body.listener_enabled).toBe('true')
    expect(body.listener_url_source).toBe('env')
    expect(body.listener_secret_source).toBe('env')
    expect(body.listener_url_effective).toBe('http://listener.test:4100')

    listenerState.enabled = false
    listenerState.url = null
    listenerState.urlSource = 'none'
    listenerState.secretSource = 'none'
  })

  it('GET (public) does NOT include the computed listener keys', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })

    const body: any = await assertResponse(
      await GET(createNextRequest('/api/settings')),
      200
    )
    expect(body.listener_enabled).toBeUndefined()
    expect(body.listener_url_effective).toBeUndefined()
  })

  it('GET (public) says whether only admins may create addresses, and nothing else about registration', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      registration_user_enabled: 'false',
      registration_ln_address: 'treasury@example.com'
    })

    const body: any = await assertResponse(
      await GET(createNextRequest('/api/settings')),
      200
    )
    expect(body.registration_user_enabled).toBe('false')
    expect(body.registration_ln_address).toBeUndefined()
  })

  it('GET (public) reads the hot snapshot; settings readers read fresh', async () => {
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })

    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    await GET(createNextRequest('/api/settings'))
    expect(getSettings).toHaveBeenLastCalledWith(undefined, { cache: 'hot' })

    // Admin UI: a save must show up at once, even on another instance.
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    await GET(createNextRequest('/api/settings'))
    expect(getSettings).toHaveBeenLastCalledWith(undefined, undefined)
  })

  it('rejects a malformed listener_url', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { listener_url: 'not a url' }
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('rejects a listener_auth_secret shorter than 32 chars', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { listener_auth_secret: 'too-short' }
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
  })

  it('accepts clearing url/secret with empty strings', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { listener_url: '', listener_auth_secret: '' }
    })
    await assertResponse(await POST(req), 200)
  })

  it('rejects enabling without a resolvable url + secret', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { listener_enabled: 'true' }
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('allows enabling when url + secret are posted together', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: {
        listener_enabled: 'true',
        listener_url: 'https://listener.example.com',
        listener_auth_secret: 'a'.repeat(40)
      }
    })
    await assertResponse(await POST(req), 200)
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'listener_enabled' },
      update: { value: 'true' },
      create: { name: 'listener_enabled', value: 'true' }
    })
  })

  it('allows disabling regardless of config', async () => {
    authAsRoot()
    const req = createNextRequest('/api/settings', {
      method: 'POST',
      body: { listener_enabled: 'false' }
    })
    await assertResponse(await POST(req), 200)
  })
})

describe('email settings', () => {
  const smtp = {
    email_default_provider: 'smtp',
    email_from_address: 'hello@wallet.test',
    smtp_host: 'mail.test',
    smtp_port: '587'
  }
  const authAsRoot = (stored: Record<string, string> = {}) => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey, ...stored })
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)
  }
  const vaultOn = () =>
    vi.mocked(getConfig).mockReturnValue({
      maintenance: { enabled: false },
      requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 },
      keyVault: { enabled: true, secret: 'k'.repeat(48) }
    } as any)
  const post = (body: Record<string, string>) =>
    POST(createNextRequest('/api/settings', { method: 'POST', body }))

  it('rejects an unknown default provider', async () => {
    authAsRoot()
    expect((await post({ email_default_provider: 'mailgun' })).status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('rejects a malformed from address', async () => {
    authAsRoot()
    expect((await post({ email_from_address: 'nope' })).status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('refuses to enable email login without a configured provider', async () => {
    authAsRoot()
    vaultOn()
    expect((await post({ email_login_enabled: 'true' })).status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('refuses to enable email login without the key vault', async () => {
    authAsRoot(smtp)
    expect((await post({ email_login_enabled: 'true' })).status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('enables email login once provider, from address and vault are set', async () => {
    authAsRoot(smtp)
    vaultOn()
    await assertResponse(await post({ email_login_enabled: 'true' }), 200)
    expect(prismaMock.settings.upsert).toHaveBeenCalledWith({
      where: { name: 'email_login_enabled' },
      update: { value: 'true' },
      create: { name: 'email_login_enabled', value: 'true' }
    })
  })

  it('advertises email login publicly only while it is usable', async () => {
    vi.mocked(validateNip98).mockRejectedValue(new Error('no auth'))
    vi.mocked(getSettings).mockResolvedValue({
      ...smtp,
      email_login_enabled: 'true'
    })
    const usable = (await assertResponse(
      await GET(createNextRequest('/api/settings')),
      200
    )) as Record<string, unknown>
    // Vault off → the toggle is stored but not advertised.
    expect(usable.email_login_enabled).toBeUndefined()

    vaultOn()
    const enabled = (await assertResponse(
      await GET(createNextRequest('/api/settings')),
      200
    )) as Record<string, unknown>
    expect(enabled.email_login_enabled).toBe('true')
  })
})

describe('POST /api/settings — BIP-353 silent payments', () => {
  const post = (body: Record<string, string>) =>
    POST(createNextRequest('/api/settings', { method: 'POST', body }))

  beforeEach(() => {
    vi.mocked(validateNip98).mockResolvedValue({ pubkey: mockPubkey } as never)
    vi.mocked(prismaMock.settings.upsert).mockResolvedValue({} as any)
  })

  it('rejects a provider that is not a DNS integration', async () => {
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    const res = await post({ silent_payments_dns_provider: 'wapu' })
    expect(res.status).toBe(400)
  })

  it('saves a provider choice without enabling the feature', async () => {
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    const res = await post({ silent_payments_dns_provider: 'cloudflare_dns' })
    expect(res.status).toBe(200)
  })

  it('refuses to enable while the chosen integration is unavailable', async () => {
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    const res = await post({
      silent_payments_enabled: 'true',
      silent_payments_dns_provider: 'cloudflare_dns'
    })
    expect(res.status).toBe(400)
    expect(prismaMock.settings.upsert).not.toHaveBeenCalled()
  })

  it('enables once the integration is enabled and configured', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      root: mockPubkey,
      cloudflare_dns_enabled: 'true',
      cloudflare_dns_token: 'tok',
      cloudflare_dns_zone_id: 'zone'
    })
    const res = await post({
      silent_payments_enabled: 'true',
      silent_payments_dns_provider: 'cloudflare_dns'
    })
    await assertResponse(res, 200)
  })

  it('allows turning the feature off without a provider', async () => {
    vi.mocked(getSettings).mockResolvedValue({ root: mockPubkey })
    const res = await post({ silent_payments_enabled: 'false' })
    await assertResponse(res, 200)
  })
})
