import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateAbsoluteUrl, bodyToPayload } from '@/lib/nip98-client'
import { validateNip98 } from '@/lib/nip98'

// Mock nostr-tools nip98
vi.mock('nostr-tools', async importOriginal => {
  const original = await importOriginal<typeof import('nostr-tools')>()
  return {
    ...original,
    nip98: {
      validateEvent: vi.fn().mockResolvedValue(true)
    }
  }
})

// Mock the public-url resolver so unit tests don't touch the DB. By default the
// configured `endpoint` is unavailable, so URL reconstruction falls back to the
// request headers — individual tests override it to assert the endpoint anchor.
vi.mock('@/lib/public-url', () => ({
  resolveConfiguredApiUrl: vi
    .fn()
    .mockRejectedValue(new Error('settings unavailable')),
  resolveDomainUrl: vi.fn().mockResolvedValue(null)
}))

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
})

describe('generateAbsoluteUrl', () => {
  it('returns absolute URL as-is', () => {
    expect(generateAbsoluteUrl('https://example.com/api')).toBe(
      'https://example.com/api'
    )
  })

  it('returns http URL as-is', () => {
    expect(generateAbsoluteUrl('http://localhost:3000/api')).toBe(
      'http://localhost:3000/api'
    )
  })

  it('prepends baseUrl to relative path starting with /', () => {
    expect(generateAbsoluteUrl('/api/test', 'https://example.com')).toBe(
      'https://example.com/api/test'
    )
  })

  it('prepends baseUrl to relative path without /', () => {
    expect(generateAbsoluteUrl('api/test', 'https://example.com')).toBe(
      'https://example.com/api/test'
    )
  })

  it('handles baseUrl with trailing slash', () => {
    expect(generateAbsoluteUrl('/path', 'https://example.com/')).toBe(
      'https://example.com/path'
    )
  })

  it('throws in server environment with no baseUrl', () => {
    // In test environment (node), window is undefined normally, but happy-dom may define it.
    // We test the branch by ensuring no window.location.origin is available.
    const originalWindow = globalThis.window
    // @ts-ignore
    delete globalThis.window
    try {
      expect(() => generateAbsoluteUrl('/path')).toThrow(
        'baseUrl is required in server environment'
      )
    } finally {
      globalThis.window = originalWindow
    }
  })
})

describe('bodyToPayload', () => {
  it('returns undefined for falsy body', () => {
    expect(bodyToPayload(null)).toBeUndefined()
    expect(bodyToPayload(undefined)).toBeUndefined()
    expect(bodyToPayload('')).toBeUndefined()
    expect(bodyToPayload(0)).toBeUndefined()
  })

  it('parses JSON string', () => {
    expect(bodyToPayload('{"key":"value"}')).toEqual({ key: 'value' })
  })

  it('wraps non-JSON string', () => {
    expect(bodyToPayload('hello')).toEqual({ body: 'hello' })
  })

  it('converts FormData to object', () => {
    const fd = new FormData()
    fd.append('name', 'Alice')
    fd.append('age', '30')
    expect(bodyToPayload(fd)).toEqual({ name: 'Alice', age: '30' })
  })

  it('converts URLSearchParams to object', () => {
    const params = new URLSearchParams({ foo: 'bar', baz: '1' })
    expect(bodyToPayload(params)).toEqual({ foo: 'bar', baz: '1' })
  })

  it('returns object body as-is', () => {
    const obj = { a: 1, b: 2 }
    expect(bodyToPayload(obj)).toBe(obj)
  })
})

describe('validateNip98', () => {
  function createNip98Event(overrides: Record<string, any> = {}) {
    return {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      pubkey: 'a'.repeat(64),
      tags: [
        ['u', 'http://localhost:3000/api/test'],
        ['method', 'GET']
      ],
      content: '',
      id: 'event_id',
      sig: 'event_sig',
      ...overrides
    }
  }

  function createNip98Request(
    event: any,
    url = 'http://localhost:3000/api/test'
  ) {
    const base64 = btoa(JSON.stringify(event))
    return new Request(url, {
      method: 'GET',
      headers: { Authorization: `Nostr ${base64}` }
    })
  }

  it('throws when Authorization header is missing', async () => {
    const request = new Request('http://localhost/api/test')
    await expect(validateNip98(request)).rejects.toThrow(
      'Authorization header is required'
    )
  })

  it('throws when header does not start with Nostr', async () => {
    const request = new Request('http://localhost/api/test', {
      headers: { Authorization: 'Bearer abc' }
    })
    await expect(validateNip98(request)).rejects.toThrow(
      'Authorization header must start with "Nostr "'
    )
  })

  it('throws when event data is empty', async () => {
    // A real Request trims header values, so the scheme arrives without its
    // trailing space and the empty token is refused one check earlier.
    const request = new Request('http://localhost/api/test', {
      headers: { Authorization: 'Nostr ' }
    })
    await expect(validateNip98(request)).rejects.toThrow(
      'Authorization header must start with "Nostr "'
    )
  })

  it('throws for invalid base64/JSON', async () => {
    const request = new Request('http://localhost/api/test', {
      headers: { Authorization: 'Nostr !!!invalid-base64!!!' }
    })
    await expect(validateNip98(request)).rejects.toThrow('Invalid event format')
  })

  it('validates a correct NIP-98 event', async () => {
    const event = createNip98Event()
    const request = createNip98Request(event)
    const result = await validateNip98(request)
    expect(result.pubkey).toBe('a'.repeat(64))
    expect(result.event).toEqual(event)
  })

  it('throws when event timestamp is too old', async () => {
    const event = createNip98Event({
      created_at: Math.floor(Date.now() / 1000) - 120
    })
    const request = createNip98Request(event)
    await expect(validateNip98(request, 60)).rejects.toThrow(
      'Event timestamp is too old or too new'
    )
  })

  it('throws when nip98.validateEvent returns false', async () => {
    const { nip98 } = await import('nostr-tools')
    vi.mocked(nip98.validateEvent).mockResolvedValueOnce(false)

    const event = createNip98Event()
    const request = createNip98Request(event)
    await expect(validateNip98(request)).rejects.toThrow(
      'Event validation failed'
    )
  })

  it('uses x-forwarded-host and x-forwarded-proto headers for URL reconstruction', async () => {
    const { nip98 } = await import('nostr-tools')
    vi.mocked(nip98.validateEvent).mockResolvedValue(true)

    const event = createNip98Event()
    const request = new Request('http://internal:3000/api/test', {
      method: 'GET',
      headers: {
        Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
        'x-forwarded-host': 'public.example.com',
        'x-forwarded-proto': 'https'
      }
    })

    await validateNip98(request)

    expect(nip98.validateEvent).toHaveBeenCalledWith(
      event,
      'https://public.example.com/api/test',
      'GET',
      expect.any(String)
    )
  })

  it('anchors URL reconstruction on the configured endpoint behind a tunnel', async () => {
    // Simulates Cloudflare Tunnel + Umbrel app_proxy: the request reaches the
    // app on an internal host with no forwarded headers, but the signed `u` tag
    // commits to the public endpoint configured in settings.
    const { nip98 } = await import('nostr-tools')
    vi.mocked(nip98.validateEvent).mockResolvedValue(true)
    const { resolveConfiguredApiUrl } = await import('@/lib/public-url')
    vi.mocked(resolveConfiguredApiUrl).mockResolvedValueOnce(
      'https://lawallet.masize.com'
    )

    const event = createNip98Event({
      tags: [
        ['u', 'https://lawallet.masize.com/api/jwt'],
        ['method', 'GET']
      ]
    })
    const request = new Request('http://internal-app:2288/api/jwt', {
      method: 'GET',
      headers: {
        Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
        host: 'internal-app:2288'
      }
    })

    await validateNip98(request)

    expect(nip98.validateEvent).toHaveBeenCalledWith(
      event,
      'https://lawallet.masize.com/api/jwt',
      'GET',
      expect.any(String)
    )
  })

  it.each([
    // Next.js builds `request.url` from the Host header.
    ['the Host header', 'https://a.test/api/jwt', {}],
    [
      'X-Forwarded-Host',
      'https://b.test/api/jwt',
      { 'x-forwarded-host': 'a.test', 'x-forwarded-proto': 'https' }
    ]
  ])(
    'rejects a token signed for another site named in %s when the endpoint is configured',
    async (_, url, spoofed) => {
      // A login token the user signed for `https://a.test` must not mint a
      // session here just because the request names that host (issue #352).
      const { nip98 } = await import('nostr-tools')
      vi.mocked(nip98.validateEvent).mockImplementationOnce(
        async (event, url) =>
          event.tags.find(tag => tag[0] === 'u')?.[1] === url
      )
      const { resolveConfiguredApiUrl } = await import('@/lib/public-url')
      vi.mocked(resolveConfiguredApiUrl).mockResolvedValueOnce('https://b.test')

      const event = createNip98Event({
        tags: [
          ['u', 'https://a.test/api/jwt'],
          ['method', 'GET']
        ]
      })
      const request = new Request(url, {
        method: 'GET',
        headers: {
          Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
          ...spoofed
        }
      })

      await expect(validateNip98(request)).rejects.toThrow(
        'Event validation failed'
      )
      expect(nip98.validateEvent).toHaveBeenCalledWith(
        event,
        'https://b.test/api/jwt',
        'GET',
        expect.any(String)
      )
    }
  )

  describe('production with no public URL configured', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    async function signInAt(
      host: string,
      configured: string | null | Error = null
    ) {
      const { nip98 } = await import('nostr-tools')
      vi.mocked(nip98.validateEvent).mockImplementationOnce(
        async (event, url) =>
          event.tags.find(tag => tag[0] === 'u')?.[1] === url
      )
      const { resolveConfiguredApiUrl } = await import('@/lib/public-url')
      if (configured instanceof Error) {
        vi.mocked(resolveConfiguredApiUrl).mockRejectedValueOnce(configured)
      } else {
        vi.mocked(resolveConfiguredApiUrl).mockResolvedValueOnce(configured)
      }
      const scheme = host.startsWith('a.test') ? 'https' : 'http'
      const event = createNip98Event({
        tags: [
          ['u', `${scheme}://${host}/api/jwt`],
          ['method', 'GET']
        ]
      })
      return validateNip98(
        new Request(`${scheme}://${host}/api/jwt`, {
          method: 'GET',
          headers: {
            Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
            host
          }
        })
      )
    }

    it('accepts the request host outside production (local dev)', async () => {
      await expect(signInAt('a.test')).resolves.toMatchObject({
        pubkey: 'a'.repeat(64)
      })
    })

    it('refuses a token for the request host in production', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const { nip98 } = await import('nostr-tools')

      await expect(signInAt('a.test')).rejects.toThrow(
        /no public address configured/
      )
      expect(nip98.validateEvent).not.toHaveBeenCalled()
      vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
    })

    it('leaves a home-node install its LAN address, and only that', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('NIP98_ALLOW_LAN_ORIGINS', 'true')
      const { nip98 } = await import('nostr-tools')

      await expect(signInAt('umbrel.local:2288')).resolves.toMatchObject({
        pubkey: 'a'.repeat(64)
      })
      await expect(signInAt('a.test')).rejects.toThrow(
        /no public address configured/
      )
      vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
    })

    it('accepts the URLs Vercel assigned to the deployment, and no other', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'wallet.example.com')
      vi.stubEnv('VERCEL_URL', 'a.test')
      const { nip98 } = await import('nostr-tools')

      await expect(signInAt('a.test')).resolves.toMatchObject({
        pubkey: 'a'.repeat(64)
      })
      // `a.test.evil` is named by the request only.
      await expect(signInAt('a.test.evil')).rejects.toThrow(
        'Event validation failed'
      )
      vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
    })

    it('accepts https://<domain> when the domain is the only address configured', async () => {
      // Emailed links point there in that case, so sign-in has to work there.
      vi.stubEnv('NODE_ENV', 'production')
      const { nip98 } = await import('nostr-tools')
      const { resolveDomainUrl } = await import('@/lib/public-url')
      vi.mocked(resolveDomainUrl).mockResolvedValue('https://a.test')

      await expect(signInAt('a.test')).resolves.toMatchObject({
        pubkey: 'a'.repeat(64)
      })
      // A configured URL is still the only one accepted when there is one.
      await expect(
        signInAt('a.test', 'https://wallet.example.com')
      ).rejects.toThrow(/Event validation failed/)

      vi.mocked(resolveDomainUrl).mockResolvedValue(null)
      vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
    })

    it('ignores X-Forwarded-Host in production', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const { nip98 } = await import('nostr-tools')
      const { resolveConfiguredApiUrl } = await import('@/lib/public-url')
      vi.mocked(resolveConfiguredApiUrl).mockResolvedValueOnce(null)
      const event = createNip98Event({
        tags: [
          ['u', 'https://a.test/api/jwt'],
          ['method', 'GET']
        ]
      })

      await expect(
        validateNip98(
          new Request('http://10.0.0.7:3000/api/jwt', {
            method: 'GET',
            headers: {
              Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
              'x-forwarded-host': 'a.test',
              'x-forwarded-proto': 'https'
            }
          })
        )
      ).rejects.toMatchObject({ code: 'PUBLIC_URL_NOT_CONFIGURED' })
      expect(nip98.validateEvent).not.toHaveBeenCalled()
    })

    it.each([
      '127.0.0.1:3000',
      '2130706433',
      '0x7f.0.0.1',
      '127.1',
      '[::1]:3000'
    ])(
      'refuses the loopback form %s in production without the LAN opt-in',
      async host => {
        vi.stubEnv('NODE_ENV', 'production')
        const { nip98 } = await import('nostr-tools')

        await expect(signInAt(host)).rejects.toMatchObject({
          code: 'PUBLIC_URL_NOT_CONFIGURED'
        })
        vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
      }
    )

    it('reports unreadable settings as an outage instead of trusting headers', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const { nip98 } = await import('nostr-tools')

      await expect(
        signInAt('a.test', new Error('db down'))
      ).rejects.toMatchObject({ statusCode: 503 })
      vi.mocked(nip98.validateEvent).mockReset().mockResolvedValue(true)
    })
  })

  describe('NIP98_ALLOW_LAN_ORIGINS (Umbrel opened locally)', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    async function signInAt(uTag: string, host: string) {
      const { nip98 } = await import('nostr-tools')
      vi.mocked(nip98.validateEvent).mockImplementationOnce(
        async (event, url) =>
          event.tags.find(tag => tag[0] === 'u')?.[1] === url
      )
      const { resolveConfiguredApiUrl } = await import('@/lib/public-url')
      vi.mocked(resolveConfiguredApiUrl).mockResolvedValueOnce(
        'https://wallet.example.com'
      )
      const event = createNip98Event({
        tags: [
          ['u', uTag],
          ['method', 'GET']
        ]
      })
      return validateNip98(
        new Request(`http://${host}/api/jwt`, {
          method: 'GET',
          headers: {
            Authorization: `Nostr ${btoa(JSON.stringify(event))}`,
            host
          }
        })
      )
    }

    it.each([
      'umbrel.local:2288',
      '192.168.1.10:2288',
      '10.0.0.5:2288',
      '172.20.0.3:2288',
      'localhost:2288'
    ])('accepts a token signed for %s when enabled', async host => {
      vi.stubEnv('NIP98_ALLOW_LAN_ORIGINS', 'true')
      await expect(
        signInAt(`http://${host}/api/jwt`, host)
      ).resolves.toMatchObject({ pubkey: 'a'.repeat(64) })
    })

    it('still accepts the configured endpoint when enabled', async () => {
      vi.stubEnv('NIP98_ALLOW_LAN_ORIGINS', 'true')
      await expect(
        signInAt('https://wallet.example.com/api/jwt', 'umbrel.local:2288')
      ).resolves.toMatchObject({ pubkey: 'a'.repeat(64) })
    })

    it('rejects a LAN origin when not enabled', async () => {
      await expect(
        signInAt('http://umbrel.local:2288/api/jwt', 'umbrel.local:2288')
      ).rejects.toThrow('Event validation failed')
    })

    it.each(['a.test', '127.evil.test', '10.0.0.5.evil.test'])(
      'still rejects the public host %s named in the request when enabled',
      async host => {
        vi.stubEnv('NIP98_ALLOW_LAN_ORIGINS', 'true')
        await expect(signInAt(`https://${host}/api/jwt`, host)).rejects.toThrow(
          'Event validation failed'
        )
        await expect(signInAt(`http://${host}/api/jwt`, host)).rejects.toThrow(
          'Event validation failed'
        )
      }
    )
  })
})

describe('validateNip98QueryToken', () => {
  function createEventsEvent(overrides: Record<string, any> = {}) {
    return {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      pubkey: 'a'.repeat(64),
      tags: [
        ['u', 'http://localhost:3000/api/events'],
        ['method', 'GET']
      ],
      content: '',
      id: 'event_id',
      sig: 'event_sig',
      ...overrides
    }
  }

  it('validates against the request URL without its query string', async () => {
    const { nip98 } = await import('nostr-tools')
    vi.mocked(nip98.validateEvent).mockResolvedValue(true)
    const { validateNip98QueryToken } = await import('@/lib/nip98')

    const event = createEventsEvent()
    const token = btoa(JSON.stringify(event))
    // The token rides in the query string it cannot sign — the candidate URL
    // handed to nostr-tools must be the bare pathname.
    const request = new Request(
      `http://localhost:3000/api/events?token=${encodeURIComponent(token)}`
    )

    const result = await validateNip98QueryToken(request, token)

    expect(result.pubkey).toBe('a'.repeat(64))
    expect(nip98.validateEvent).toHaveBeenCalledWith(
      event,
      'http://localhost:3000/api/events',
      'GET',
      ''
    )
  })

  it('rejects stale events', async () => {
    const { validateNip98QueryToken } = await import('@/lib/nip98')
    const event = createEventsEvent({
      created_at: Math.floor(Date.now() / 1000) - 120
    })
    const token = btoa(JSON.stringify(event))
    const request = new Request('http://localhost:3000/api/events')

    await expect(validateNip98QueryToken(request, token)).rejects.toThrow(
      'Event timestamp is too old or too new'
    )
  })

  it('rejects garbage tokens', async () => {
    const { validateNip98QueryToken } = await import('@/lib/nip98')
    const request = new Request('http://localhost:3000/api/events')

    await expect(
      validateNip98QueryToken(request, '!!!not-base64!!!')
    ).rejects.toThrow('Invalid event format')
  })
})
