import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getConfig } = vi.hoisted(() => ({ getConfig: vi.fn() }))
vi.mock('@/lib/config', () => ({ getConfig }))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}))
vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveSelfOrigin: vi.fn(async () => 'http://self.test'),
  resolveLocalDestination: vi.fn(async () => null)
}))

import {
  LOOKUP_DEPTH_HEADER,
  MAX_SELF_CALL_DEPTH,
  SELF_CALL_HEADER,
  isSelfCall,
  remoteHopHeaders,
  selfCallHeaders,
  withSelfCallDepth
} from '@/lib/proxy/self-call'
import { requestDestinationInvoice } from '@/lib/proxy/lnurl'

const url = new URL('http://127.0.0.1:3000/api/lud16/alice/cb?amount=1000')

/** Runs `inside` the way a route serving `target` with `headers` would. */
function serve<T>(
  target: URL | string,
  headers: Record<string, string>,
  inside: () => T
): T {
  return withSelfCallDepth(inside)(new Request(target, { headers }))
}
const accepted = (target: URL | string, headers = selfCallHeaders(url)) =>
  serve(target, headers, isSelfCall)

/** A proof this instance would mint `depth` self-calls into a chain. */
function proofAtDepth(depth: number): Record<string, string> {
  return depth === 1
    ? selfCallHeaders(url)
    : serve(url, proofAtDepth(depth - 1), () => selfCallHeaders(url))
}

beforeEach(() => {
  getConfig.mockReturnValue({
    jwt: { secret: 'test-self-call-secret-0123456789abcdef' }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('self-call proof', () => {
  it('accepts a request this instance signed for that exact URL', () => {
    expect(accepted(url)).toBe(true)
  })

  // The two halves have to agree on what is signed: this is the real fetch a
  // local forwarding destination goes through.
  it('is carried by the loopback fetch to a local callback', async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) =>
        new Response(JSON.stringify({ status: 'ERROR' }))
    )
    vi.stubGlobal('fetch', fetchMock)

    await requestDestinationInvoice({
      metadata: { callback: 'http://self.test/api/lud16/alice/cb' } as never,
      amountMsats: 21000
    }).catch(() => {})

    const [fetched, init] = fetchMock.mock.calls[0]
    expect(fetched.search).toBe('?amount=21000')
    expect(accepted(fetched, init.headers as Record<string, string>)).toBe(true)
  })

  it('accepts it on another host: only the path and query are bound', () => {
    expect(
      accepted('https://pay.example.com/api/lud16/alice/cb?amount=1000')
    ).toBe(true)
  })

  it.each([
    ['another path', 'http://127.0.0.1:3000/api/lud16/bob/cb?amount=1000'],
    ['another query', 'http://127.0.0.1:3000/api/lud16/alice/cb?amount=2000']
  ])('rejects a proof replayed on %s', (_label, target) => {
    expect(accepted(target)).toBe(false)
  })

  it('rejects a request without the header, or with a forged one', () => {
    expect(accepted(url, {})).toBe(false)
    expect(
      accepted(url, {
        [SELF_CALL_HEADER]: `${Date.now()}.1.${'0'.repeat(64)}`
      })
    ).toBe(false)
    expect(accepted(url, { [SELF_CALL_HEADER]: 'garbage' })).toBe(false)
    expect(accepted(url, { 'user-agent': 'LaWallet-LUD16-Proxy/1' })).toBe(
      false
    )
  })

  it('rejects a proof older than a minute', () => {
    vi.useFakeTimers()
    const headers = selfCallHeaders(url)
    vi.advanceTimersByTime(61_000)

    expect(accepted(url, headers)).toBe(false)
  })

  it('rejects a proof dated more than a minute ahead', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 61_000)
    const headers = selfCallHeaders(url)
    vi.useRealTimers()

    expect(accepted(url, headers)).toBe(false)
  })

  // The timestamp is signed: an old proof cannot be kept alive by re-dating it.
  it('rejects an expired proof given a fresh timestamp', () => {
    vi.useFakeTimers()
    const [, depth, signature] =
      selfCallHeaders(url)[SELF_CALL_HEADER].split('.')
    vi.advanceTimersByTime(61_000)

    expect(
      accepted(url, {
        [SELF_CALL_HEADER]: `${Date.now()}.${depth}.${signature}`
      })
    ).toBe(false)
  })

  it('is not a self-call outside a wrapped handler', () => {
    expect(isSelfCall()).toBe(false)
  })
})

// `a` proxies `b` and `b` aliases `a`: every lookup re-enters the route over
// HTTP. Off the public limiter, the depth in the proof is what stops it.
describe('self-call depth', () => {
  const depthOf = (headers: Record<string, string>) =>
    Number(headers[SELF_CALL_HEADER].split('.')[1])

  it('counts each self-call made while serving one', () => {
    expect(depthOf(proofAtDepth(1))).toBe(1)
    expect(depthOf(proofAtDepth(3))).toBe(3)
  })

  it('refuses to go past the limit, so a cycle ends', () => {
    const deepest = proofAtDepth(MAX_SELF_CALL_DEPTH)

    expect(accepted(url, deepest)).toBe(true)
    expect(() => serve(url, deepest, () => selfCallHeaders(url))).toThrow(
      'chain is too deep'
    )
  })

  it('sends nothing to a local callback once the chain is that deep', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const callback = new URL('http://self.test/api/lud16/alice/cb')

    await expect(
      serve(url, proofAtDepth(MAX_SELF_CALL_DEPTH), () =>
        requestDestinationInvoice({
          metadata: { callback: callback.href } as never,
          amountMsats: 21000
        })
      )
    ).rejects.toThrow('chain is too deep')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not let a caller rewrite the depth it was given', () => {
    const [timestamp, , signature] =
      proofAtDepth(MAX_SELF_CALL_DEPTH)[SELF_CALL_HEADER].split('.')

    expect(
      accepted(url, { [SELF_CALL_HEADER]: `${timestamp}.1.${signature}` })
    ).toBe(false)
  })

  it.each(['0', '-1', '1.5', String(MAX_SELF_CALL_DEPTH + 1), 'x'])(
    'rejects a proof claiming depth %s',
    depth => {
      const [timestamp, , signature] =
        selfCallHeaders(url)[SELF_CALL_HEADER].split('.')

      expect(
        accepted(url, {
          [SELF_CALL_HEADER]: `${timestamp}.${depth}.${signature}`
        })
      ).toBe(false)
    }
  )
})

// An alias to another server: that server can redirect the lookup back here
// under any hostname, where it would otherwise start a fresh chain every time.
describe('lookup depth across a remote hop', () => {
  const depthSent = () => Number(remoteHopHeaders()[LOOKUP_DEPTH_HEADER])
  const returning = (depth: string) => ({ [LOOKUP_DEPTH_HEADER]: depth })

  it('starts at 1 for a public request', () => {
    expect(depthSent()).toBe(1)
  })

  it('continues the count a returning lookup carries', () => {
    expect(serve(url, returning('3'), depthSent)).toBe(4)
    expect(
      serve(url, returning('3'), () => selfCallHeaders(url))[
        SELF_CALL_HEADER
      ].split('.')[1]
    ).toBe('4')
  })

  it('ends a redirect loop at the limit', () => {
    let headers = remoteHopHeaders()
    for (let hop = 1; hop < MAX_SELF_CALL_DEPTH; hop++) {
      headers = serve(url, headers, remoteHopHeaders)
    }

    expect(() => serve(url, headers, remoteHopHeaders)).toThrow(
      'chain is too deep'
    )
  })

  it('earns no exemption from the rate limit', () => {
    expect(serve(url, returning('2'), isSelfCall)).toBe(false)
  })

  it.each(['0', '-3', 'abc', ''])('ignores a depth of "%s"', value => {
    expect(serve(url, returning(value), depthSent)).toBe(1)
  })

  it('caps an absurd depth instead of trusting it', () => {
    expect(() => serve(url, returning('1e9'), remoteHopHeaders)).toThrow(
      'chain is too deep'
    )
  })

  it('cannot lower the depth of a signed self-call', () => {
    const headers = { ...proofAtDepth(3), ...returning('1') }

    expect(serve(url, headers, depthSent)).toBe(4)
    expect(serve(url, headers, isSelfCall)).toBe(true)
  })
})

// JWT_SECRET is optional (NIP-98-only instances): self-calls must still be
// recognisable, or they are back on the shared public budget.
describe('self-call secret', () => {
  it.each([
    ['the NWC vault secret', { nwcVault: { secret: 'n'.repeat(32) } }],
    ['the key vault secret', { keyVault: { secret: 'k'.repeat(32) } }],
    ['a process-local secret', {}]
  ])('signs and verifies with %s when there is no JWT secret', (_l, config) => {
    getConfig.mockReturnValue(config)

    expect(accepted(url)).toBe(true)
  })

  it('signs and verifies when the config cannot be read at all', () => {
    getConfig.mockImplementation(() => {
      throw new Error('config unavailable')
    })

    expect(accepted(url)).toBe(true)
  })

  // Two workers of one instance with no secret configured: each has its own
  // process-local key, so they must agree on something else.
  it('verifies a proof minted by another worker sharing only the database', async () => {
    getConfig.mockReturnValue({})
    vi.stubEnv('DATABASE_URL', 'postgresql://app:s3cret@db.internal/lawallet')
    const headers = selfCallHeaders(url)

    vi.resetModules()
    const otherWorker = await import('@/lib/proxy/self-call')
    const served = otherWorker.withSelfCallDepth(otherWorker.isSelfCall)

    expect(served(new Request(url, { headers }))).toBe(true)
  })

  it('does not verify another process when they share nothing', async () => {
    getConfig.mockReturnValue({})
    vi.stubEnv('DATABASE_URL', '')
    const headers = selfCallHeaders(url)

    vi.resetModules()
    const otherWorker = await import('@/lib/proxy/self-call')
    const served = otherWorker.withSelfCallDepth(otherWorker.isSelfCall)

    expect(served(new Request(url, { headers }))).toBe(false)
  })

  it('does not accept a proof made under another secret', () => {
    const headers = selfCallHeaders(url)
    getConfig.mockReturnValue({ jwt: { secret: 'another-secret-'.repeat(3) } })

    expect(accepted(url, headers)).toBe(false)
  })
})
