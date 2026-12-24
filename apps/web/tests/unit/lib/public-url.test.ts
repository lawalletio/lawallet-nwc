import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

import {
  resolveApiUrl,
  resolveAddressDomain,
  resolveConfiguredApiUrl,
  resolvePublicEndpoint
} from '@/lib/public-url'
import { getSettings } from '@/lib/settings'

/** Minimal request stub exposing a `host` header. */
function req(host?: string) {
  return {
    headers: {
      get: (k: string) => (k.toLowerCase() === 'host' ? (host ?? null) : null)
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveApiUrl', () => {
  it('uses the endpoint setting when set, preserving its protocol', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      endpoint: 'https://beta.lacrypta.ar'
    })
    expect(await resolveApiUrl(req('localhost:55067'))).toBe(
      'https://beta.lacrypta.ar'
    )
  })

  it('falls back to the request host when endpoint is empty — NOT the lightning domain', async () => {
    // The exact bug scenario: a public address domain is set but endpoint is not.
    vi.mocked(getSettings).mockResolvedValue({
      endpoint: '',
      domain: 'lacrypta.ar'
    })
    expect(await resolveApiUrl(req('localhost:55067'))).toBe(
      'http://localhost:55067'
    )
  })

  it('defaults to localhost:3000 when neither endpoint nor host header is present', async () => {
    vi.mocked(getSettings).mockResolvedValue({})
    expect(await resolveApiUrl(req())).toBe('http://localhost:3000')
  })

  it('uses https for a non-local request host fallback', async () => {
    vi.mocked(getSettings).mockResolvedValue({ endpoint: '' })
    expect(await resolveApiUrl(req('app.example.com'))).toBe(
      'https://app.example.com'
    )
  })

  it('adds a scheme to a bare-host endpoint setting', async () => {
    vi.mocked(getSettings).mockResolvedValue({ endpoint: 'app.example.com' })
    expect(await resolveApiUrl(req('localhost:3000'))).toBe(
      'https://app.example.com'
    )
  })
})

describe('resolveAddressDomain', () => {
  it('uses the domain setting even when endpoint is a different host', async () => {
    // The exact bug scenario: text/identifier must say the domain, not the API host.
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'lawallet.io',
      endpoint: 'https://beta.lawallet.io'
    })
    expect(await resolveAddressDomain(req('beta.lawallet.io'))).toBe(
      'lawallet.io'
    )
  })

  it('uses the domain setting verbatim as the address host', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'app.lacrypta.ar',
      endpoint: ''
    })
    expect(await resolveAddressDomain(req())).toBe('app.lacrypta.ar')
  })

  it('falls back to the endpoint host when domain is unset', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      domain: '',
      endpoint: 'https://beta.lacrypta.ar'
    })
    expect(await resolveAddressDomain(req('localhost:55067'))).toBe(
      'beta.lacrypta.ar'
    )
  })

  it('falls back to the request host when neither domain nor endpoint is set', async () => {
    vi.mocked(getSettings).mockResolvedValue({})
    expect(await resolveAddressDomain(req('localhost:55067'))).toBe(
      'localhost:55067'
    )
  })

  it('defaults to localhost:3000 as the last resort', async () => {
    vi.mocked(getSettings).mockResolvedValue({})
    expect(await resolveAddressDomain(req())).toBe('localhost:3000')
  })
})

describe('PUBLIC_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('stands in for an unset endpoint everywhere the endpoint is read', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://Wallet.Example.com/')
    vi.mocked(getSettings).mockResolvedValue({ endpoint: '' })

    expect(await resolveConfiguredApiUrl()).toBe('https://wallet.example.com')
    expect(await resolveApiUrl(req('evil.test'))).toBe(
      'https://wallet.example.com'
    )
    expect(await resolvePublicEndpoint(req('evil.test'))).toEqual({
      host: 'wallet.example.com',
      url: 'https://wallet.example.com'
    })
    expect(await resolveAddressDomain(req('evil.test'))).toBe(
      'wallet.example.com'
    )
  })

  it('loses to the endpoint setting, and to domain for the address host', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://env.example.com')
    vi.mocked(getSettings).mockResolvedValue({
      endpoint: 'https://beta.lacrypta.ar',
      domain: 'lacrypta.ar'
    })

    expect(await resolveConfiguredApiUrl()).toBe('https://beta.lacrypta.ar')
    expect((await resolvePublicEndpoint(req('evil.test'))).url).toBe(
      'https://beta.lacrypta.ar'
    )
    expect(await resolveAddressDomain(req('evil.test'))).toBe('lacrypta.ar')
  })

  it('loses to the domain setting when building URLs', async () => {
    // An installer writes PUBLIC_URL before any admin exists (its local
    // address). Once an admin names the domain, links must not keep
    // pointing at the install-time address.
    vi.stubEnv('PUBLIC_URL', 'http://127.0.0.1:3000')
    vi.mocked(getSettings).mockResolvedValue({ domain: 'lacrypta.ar' })

    expect(await resolvePublicEndpoint(req('evil.test'))).toEqual({
      host: 'lacrypta.ar',
      url: 'https://lacrypta.ar'
    })
  })

  it('is nothing configured when blank', async () => {
    vi.stubEnv('PUBLIC_URL', '')
    vi.mocked(getSettings).mockResolvedValue({})
    expect(await resolveConfiguredApiUrl()).toBeNull()
  })
})

describe('resolvePublicEndpoint — configuredOnly', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('refuses the request Host in production when nothing is configured', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.mocked(getSettings).mockResolvedValue({})

    await expect(
      resolvePublicEndpoint(req('evil.test'), { configuredOnly: true })
    ).rejects.toMatchObject({ statusCode: 503 })
    // Callers that did not ask keep the fallback (LNURL callbacks, manifests).
    expect((await resolvePublicEndpoint(req('evil.test'))).host).toBe(
      'evil.test'
    )
  })

  it.each([
    [{ endpoint: 'https://app.example.com' }, undefined],
    [{ domain: 'example.com' }, undefined],
    [{}, 'https://app.example.com']
  ])(
    'answers in production from settings %o / PUBLIC_URL %s',
    async (settings, publicUrl) => {
      vi.stubEnv('NODE_ENV', 'production')
      if (publicUrl) vi.stubEnv('PUBLIC_URL', publicUrl)
      vi.mocked(getSettings).mockResolvedValue(settings)

      const { host } = await resolvePublicEndpoint(req('evil.test'), {
        configuredOnly: true
      })
      expect(host).not.toBe('evil.test')
    }
  )

  it('uses a platform-assigned URL in production: the requested one, else production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'wallet.example.com')
    vi.stubEnv('VERCEL_URL', 'preview-abc.vercel.app')
    vi.mocked(getSettings).mockResolvedValue({})

    expect(
      await resolvePublicEndpoint(req('preview-abc.vercel.app'), {
        configuredOnly: true
      })
    ).toEqual({
      host: 'preview-abc.vercel.app',
      url: 'https://preview-abc.vercel.app'
    })
    expect(
      (await resolvePublicEndpoint(req('evil.test'), { configuredOnly: true }))
        .url
    ).toBe('https://wallet.example.com')
  })

  it('keeps the Host fallback outside production', async () => {
    vi.mocked(getSettings).mockResolvedValue({})
    expect(
      (
        await resolvePublicEndpoint(req('localhost:3000'), {
          configuredOnly: true
        })
      ).url
    ).toBe('http://localhost:3000')
  })
})
