import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { delay, http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  detectPlatform,
  normalizeDomainProbeInput,
  probeDomainRouting,
  type RootSample
} from '@/lib/domain-onboarding'

const DOMAIN = 'shop.example'
const ROOT = `https://${DOMAIN}/`
const WELL_KNOWN = `https://${DOMAIN}/.well-known`
const ENDPOINT = `https://${DOMAIN}`

type Reply = (request: Request) => Response | Promise<Response>

/**
 * Plays the domain being onboarded. Every part answers like a healthy
 * LaWallet instance hosted on the domain itself unless a test replaces it.
 */
function domainAnswers(overrides: Partial<Record<string, Reply>> = {}) {
  const replies: Record<string, Reply> = {
    root: () => HttpResponse.html('<h1>Shop</h1>'),
    instance: request =>
      HttpResponse.json({
        service: 'lawallet',
        probe: new URL(request.url).searchParams.get('probe')
      }),
    lnurl: request =>
      HttpResponse.json({
        tag: 'payRequest',
        callback: `${ENDPOINT}/api/lud16/x/cb?probe=${new URL(request.url).searchParams.get('probe')}`
      }),
    nip05: () => HttpResponse.json({ names: {} }),
    ...overrides
  }
  server.use(
    http.get(ROOT, ({ request }) => replies.root(request)),
    http.get(`${WELL_KNOWN}/lawallet.json`, ({ request }) =>
      replies.instance(request)
    ),
    http.get(`${WELL_KNOWN}/lnurlp/:name`, ({ request }) =>
      replies.lnurl(request)
    ),
    http.get(`${WELL_KNOWN}/nostr.json`, ({ request }) =>
      replies.nip05(request)
    )
  )
}

const probe = () => probeDomainRouting({ domain: DOMAIN, endpoint: ENDPOINT })

function sample(overrides: Partial<RootSample> = {}): RootSample {
  return { url: ROOT, status: 200, headers: {}, body: '', ...overrides }
}

afterEach(() => {
  vi.useRealTimers()
})

// The first fetch of a worker loads the HTTP stack. On a loaded machine that
// alone has taken seconds, which the probe's own 5s timeout would report as a
// dead domain: pay for it here, outside any test.
beforeAll(async () => {
  server.use(http.get('https://warmup.test/', () => new HttpResponse(null)))
  await fetch('https://warmup.test/')
}, 30_000)

describe('normalizeDomainProbeInput', () => {
  it.each(['', 'not a domain', 'https://', 'example', '-bad-.com', 'a..com'])(
    'refuses %j as a domain',
    domain => {
      expect(() => normalizeDomainProbeInput({ domain })).toThrow(
        'Enter a valid domain without protocol'
      )
    }
  )

  it('probes a local instance over plain http', () => {
    expect(normalizeDomainProbeInput({ domain: 'localhost:3000' })).toEqual({
      domain: 'localhost:3000',
      endpoint: 'http://localhost:3000'
    })
  })
})

describe('detectPlatform', () => {
  it.each([
    ['netlify', sample({ headers: { 'x-nf-request-id': '01H' } })],
    [
      'cloudflare',
      sample({ headers: { 'cf-ray': '8a1b', server: 'cloudflare' } })
    ],
    [
      'vite',
      sample({ body: '<script type="module" crossorigin src="/a.js">' })
    ],
    ['php', sample({ headers: { 'x-powered-by': 'PHP/8.2' } })],
    ['nginx', sample({ headers: { server: 'nginx/1.25' } })],
    ['static', sample({ body: '<h1>Hello</h1>' })],
    ['static', sample({ status: 404, body: 'Not found' })]
  ])('recognises %s', (kind, root) => {
    expect(detectPlatform(root).kind).toBe(kind)
  })

  it('does not guess a stack from a server error page', () => {
    expect(
      detectPlatform(sample({ status: 502, body: 'Bad gateway' }))
    ).toEqual({
      kind: 'unknown',
      label: 'Unknown stack',
      confidence: 'low',
      evidence: []
    })
  })

  it('reports why an unreachable root could not be identified', () => {
    expect(
      detectPlatform(sample({ status: 0, error: 'getaddrinfo ENOTFOUND' }))
    ).toMatchObject({ kind: 'unknown', evidence: ['getaddrinfo ENOTFOUND'] })
  })

  it('needs both Lightning metadata and Next.js assets to call a site LaWallet', () => {
    expect(
      detectPlatform(sample({ body: 'We accept nostr zaps <b>lawallet</b>' }))
        .kind
    ).toBe('static')
    expect(
      detectPlatform(
        sample({ body: 'lawallet <script src="/_next/static/x.js">' })
      ).kind
    ).toBe('lawallet')
  })
})

describe('probeDomainRouting', () => {
  it('reports a domain that routes everything here as ready and direct', async () => {
    domainAnswers()

    const result = await probe()

    expect(result).toMatchObject({
      status: 'ready',
      direct: true,
      checks: {
        instance: { state: 'pass' },
        lnurl: { state: 'pass' },
        nip05: { state: 'pass' }
      }
    })
  })

  it('asks for a rewrite, without throwing, when the domain cannot be reached at all', async () => {
    const down: Reply = () => HttpResponse.error()
    domainAnswers({ root: down, instance: down, lnurl: down, nip05: down })

    const result = await probe()

    expect(result.status).toBe('rewrite-needed')
    expect(result.direct).toBe(false)
    expect(result.platform.kind).toBe('unknown')
    expect(result.platform.evidence).toHaveLength(1)
    expect(result.checks.instance).toMatchObject({
      state: 'fail',
      detail: 'LaWallet instance probe failed.'
    })
    expect(result.checks.lnurl).toMatchObject({
      state: 'fail',
      detail: 'Discovery request failed.'
    })
    expect(result.checks.nip05).toMatchObject({
      state: 'fail',
      detail: 'Nostr discovery request failed.'
    })
  })

  it('gives up on a domain that accepts the connection and never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const hang: Reply = async () => {
      await delay('infinite')
      return new Response()
    }
    domainAnswers({ root: hang, instance: hang, lnurl: hang, nip05: hang })

    const pending = probe()
    // The root sample times out first, then the three probes together.
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    const result = await pending

    expect(result.status).toBe('rewrite-needed')
    expect(result.checks.lnurl.state).toBe('fail')
    expect(result.checks.nip05.state).toBe('fail')
    expect(result.checks.instance.state).toBe('fail')
  })

  it('waits for DNS instead of asking for a rewrite when the instance answers but Nostr discovery does not', async () => {
    domainAnswers({ nip05: () => new HttpResponse(null, { status: 404 }) })

    const result = await probe()

    expect(result.status).toBe('pending')
    expect(result.direct).toBe(true)
    expect(result.checks.nip05).toMatchObject({
      state: 'fail',
      detail: 'Nostr discovery did not return names.'
    })
  })

  it.each([
    ['an HTML page', () => HttpResponse.html('<h1>404</h1>')],
    ['JSON without names', () => HttpResponse.json({ ok: true })],
    ['names that are not a map', () => HttpResponse.json({ names: 'alice' })],
    ['a null document', () => HttpResponse.json(null)],
    [
      'the right document with an error status',
      () => HttpResponse.json({ names: {} }, { status: 500 })
    ]
  ] as Array<[string, Reply]>)(
    'does not accept %s as Nostr discovery',
    async (_, nip05) => {
      domainAnswers({ nip05 })

      const result = await probe()

      expect(result.checks.nip05.state).toBe('fail')
      expect(result.status).not.toBe('ready')
    }
  )

  it.each([
    ['an HTML page', () => HttpResponse.html('<h1>WordPress</h1>')],
    [
      'a payRequest that calls back to another server',
      () =>
        HttpResponse.json({
          tag: 'payRequest',
          callback: 'https://other-wallet.example/cb'
        })
    ],
    [
      'the right callback under another LNURL tag',
      () =>
        HttpResponse.json({
          tag: 'withdrawRequest',
          callback: `${ENDPOINT}/cb`
        })
    ],
    [
      'the right payRequest with an error status',
      (request: Request) =>
        HttpResponse.json(
          {
            tag: 'payRequest',
            callback: `${ENDPOINT}/cb?probe=${new URL(request.url).searchParams.get('probe')}`
          },
          { status: 503 }
        )
    ],
    [
      'a cached payRequest that does not echo this probe',
      () =>
        HttpResponse.json({
          tag: 'payRequest',
          callback: `${ENDPOINT}/cb?probe=someone-elses-probe`,
          metadata: '[["text/plain","pay"]]'
        })
    ]
  ] as Array<[string, Reply]>)(
    'does not accept %s as LNURL discovery',
    async (_, lnurl) => {
      domainAnswers({ lnurl })

      const result = await probe()

      expect(result.checks.lnurl).toMatchObject({
        state: 'fail',
        detail: 'Discovery did not return this instance callback.'
      })
      expect(result.status).not.toBe('ready')
    }
  )

  it('fails LNURL discovery, without throwing, when the callback is not a URL', async () => {
    domainAnswers({
      lnurl: () =>
        HttpResponse.json({ tag: 'payRequest', callback: '/api/lud16/x/cb' })
    })

    const result = await probe()

    expect(result.checks.lnurl).toMatchObject({
      state: 'fail',
      detail: 'Discovery request failed.'
    })
  })

  it('accepts a probe echoed in the metadata when the callback carries no query', async () => {
    domainAnswers({
      lnurl: request =>
        HttpResponse.json({
          tag: 'payRequest',
          callback: `${ENDPOINT}/cb`,
          metadata: `[["text/plain","probe ${new URL(request.url).searchParams.get('probe')}"]]`
        })
    })

    expect((await probe()).checks.lnurl.state).toBe('pass')
  })

  it.each([
    ['another service', () => HttpResponse.json({ service: 'btcpay' })],
    [
      'a LaWallet that echoes a different probe',
      () => HttpResponse.json({ service: 'lawallet', probe: 'stale' })
    ],
    ['an HTML page', () => HttpResponse.html('<h1>Shop</h1>')]
  ] as Array<[string, Reply]>)(
    'does not treat %s as this instance, so the domain is not direct',
    async (_, instance) => {
      domainAnswers({ instance })

      const result = await probe()

      expect(result.checks.instance).toMatchObject({
        state: 'fail',
        detail: 'Discovery is not routed to this LaWallet instance.'
      })
      expect(result.direct).toBe(false)
      // LNURL and NIP-05 still reach this instance: that is what verifies it.
      expect(result.status).toBe('ready')
    }
  )
})
