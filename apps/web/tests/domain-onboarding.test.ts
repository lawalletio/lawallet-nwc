import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildInstructionOptions,
  buildInstructionProfile,
  detectPlatform,
  LNURL_VERIFY_USERNAME,
  normalizeDomainProbeInput,
  probeDomainRouting,
  type RootSample
} from '@/lib/domain-onboarding'

function sample(
  body: string,
  headers: Record<string, string> = {}
): RootSample {
  return {
    url: 'https://example.com',
    status: 200,
    headers,
    body
  }
}

describe('domain onboarding helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes domain and endpoint values', () => {
    expect(
      normalizeDomainProbeInput({
        domain: ' HTTPS://Example.COM/path ',
        endpoint: 'APP.Example.com/'
      })
    ).toEqual({
      domain: 'example.com',
      endpoint: 'https://app.example.com'
    })
  })

  it('leaves no whitespace around a host that had it inside the input', () => {
    for (const domain of ['foo.com /x', 'https:// foo.com']) {
      expect(normalizeDomainProbeInput({ domain })).toEqual({
        domain: 'foo.com',
        endpoint: 'https://foo.com'
      })
    }
  })

  it('defaults endpoint to the root domain', () => {
    expect(normalizeDomainProbeInput({ domain: 'example.com' })).toEqual({
      domain: 'example.com',
      endpoint: 'https://example.com'
    })
  })

  it('detects WordPress', () => {
    const platform = detectPlatform(
      sample('<link href="/wp-content/theme.css">')
    )
    expect(platform.kind).toBe('wordpress')
    expect(platform.confidence).toBe('high')
  })

  it('detects Next.js and Vercel', () => {
    expect(
      detectPlatform(sample('<script id="__NEXT_DATA__"></script>')).kind
    ).toBe('nextjs')
    expect(
      detectPlatform(sample('', { 'x-vercel-id': 'gru1::abc' })).kind
    ).toBe('vercel')
  })

  it('returns tailored rewrite instructions', () => {
    const wordpress = buildInstructionProfile(
      {
        kind: 'wordpress',
        label: 'WordPress',
        confidence: 'high',
        evidence: []
      },
      'example.com',
      'https://lawallet.example.com'
    )
    expect(wordpress.snippet).toContain('RewriteRule')
    expect(wordpress.tip).toContain('lawallet.example.com')

    const nextjs = buildInstructionProfile(
      { kind: 'nextjs', label: 'Next.js', confidence: 'high', evidence: [] },
      'example.com',
      'https://lawallet.example.com'
    )
    expect(nextjs.snippet).toContain('async rewrites')
  })

  it('returns selectable instruction options', () => {
    const options = buildInstructionOptions(
      'example.com',
      'https://gateway.example.com'
    )
    const labels = options.map(option => option.label)

    expect(labels).toEqual(
      expect.arrayContaining([
        '.htaccess',
        'Next.js',
        'Vite',
        'PHP / Apache',
        'Nginx',
        'Vercel',
        'Netlify',
        'Cloudflare Worker',
        'Caddy'
      ])
    )
    expect(options.find(option => option.kind === 'nextjs')?.snippet).toContain(
      'async rewrites'
    )
  })

  it('uses the API gateway as rewrite target when root domain is not LaWallet', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url)
      if (href === 'https://example.com') {
        return new Response('<link href="/wp-content/theme.css">', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      }
      if (href.includes('/.well-known/lnurlp/')) {
        return Response.json({
          tag: 'payRequest',
          callback: 'https://gateway.example.com/api/lnurl/callback'
        })
      }
      if (href.includes('/.well-known/lawallet.json')) {
        const probe = new URL(href).searchParams.get('probe')
        return Response.json({ service: 'lawallet', probe })
      }
      if (href.includes('/.well-known/nostr.json')) {
        return Response.json({ names: {} })
      }
      return new Response('', { status: 404 })
    })

    const result = await probeDomainRouting({
      domain: 'example.com',
      endpoint: 'https://example.com',
      apiGatewayEndpoint: 'https://gateway.example.com',
      lnurlUsername: 'satoshi'
    })

    expect(result.endpoint).toBe('https://gateway.example.com')
    expect(result.status).toBe('ready')
    expect(result.instructions.snippet).toContain(
      'https://gateway.example.com/.well-known/'
    )
  })

  it('probes LNURL routing without requiring a real lightning address', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url)
      if (href === 'https://example.com') {
        return new Response('<link href="/wp-content/theme.css">', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      }
      if (href.includes('/.well-known/lnurlp/')) {
        const parsed = new URL(href)
        const probe = parsed.searchParams.get('probe')
        expect(parsed.pathname).toBe(
          `/.well-known/lnurlp/${LNURL_VERIFY_USERNAME}`
        )
        expect(probe).toBeTruthy()

        return Response.json({
          tag: 'payRequest',
          callback: `https://gateway.example.com/api/lud16/${LNURL_VERIFY_USERNAME}/cb?probe=${probe}`
        })
      }
      if (href.includes('/.well-known/lawallet.json')) {
        const probe = new URL(href).searchParams.get('probe')
        return Response.json({ service: 'lawallet', probe })
      }
      if (href.includes('/.well-known/nostr.json')) {
        return Response.json({ names: {} })
      }
      return new Response('', { status: 404 })
    })

    const result = await probeDomainRouting({
      domain: 'example.com',
      endpoint: 'https://example.com',
      apiGatewayEndpoint: 'https://gateway.example.com'
    })

    expect(result.checks.lnurl.state).toBe('pass')
    expect(result.checks.lnurl.url).toContain(
      `/.well-known/lnurlp/${LNURL_VERIFY_USERNAME}`
    )
  })

  it('verifies the domain when LNURL and NIP-05 resolve, even if lawallet.json does not', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url)
      if (href === 'https://example.com') {
        return new Response('<link href="/wp-content/theme.css">', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      }
      if (href.includes('/.well-known/lnurlp/')) {
        const probe = new URL(href).searchParams.get('probe')
        return Response.json({
          tag: 'payRequest',
          callback: `https://gateway.example.com/api/lud16/${LNURL_VERIFY_USERNAME}/cb?probe=${probe}`
        })
      }
      if (href.includes('/.well-known/nostr.json')) {
        return Response.json({ names: {} })
      }
      // lawallet.json is not routed (e.g. the rewrite only forwards lnurlp + nostr.json)
      if (href.includes('/.well-known/lawallet.json')) {
        return new Response('', { status: 404 })
      }
      return new Response('', { status: 404 })
    })

    const result = await probeDomainRouting({
      domain: 'example.com',
      endpoint: 'https://example.com',
      apiGatewayEndpoint: 'https://gateway.example.com'
    })

    expect(result.checks.lnurl.state).toBe('pass')
    expect(result.checks.nip05.state).toBe('pass')
    expect(result.checks.instance.state).toBe('fail')
    expect(result.status).toBe('ready')
  })

  it('does not trust LaWallet-looking root pages without the instance probe', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const href = String(url)
      if (href === 'https://lacrypta.dev') {
        return new Response(
          '<script src="/_next/static/app.js"></script><p>LaWallet</p>',
          {
            status: 200,
            headers: { 'content-type': 'text/html' }
          }
        )
      }
      if (href.includes('/.well-known/lawallet.json')) {
        return Response.json({ service: 'other', probe: 'wrong' })
      }
      if (href.includes('/.well-known/nostr.json')) {
        return Response.json({ names: {} })
      }
      return new Response('', { status: 404 })
    })

    const result = await probeDomainRouting({
      domain: 'lacrypta.dev',
      endpoint: 'https://lacrypta.dev',
      apiGatewayEndpoint: 'https://lawallet.lacrypta.dev',
      lnurlUsername: 'satoshi'
    })

    expect(result.platform.kind).toBe('lawallet')
    expect(result.checks.instance.state).toBe('fail')
    expect(result.status).toBe('rewrite-needed')
    expect(result.instructions.title).not.toBe('Domain is already on LaWallet')
  })
})
