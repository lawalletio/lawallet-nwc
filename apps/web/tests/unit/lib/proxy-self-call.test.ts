import { afterEach, describe, expect, it, vi } from 'vitest'

const { getConfig } = vi.hoisted(() => ({
  getConfig: vi.fn(() => ({
    jwt: { secret: 'test-self-call-secret-0123456789abcdef' }
  }))
}))
vi.mock('@/lib/config', () => ({ getConfig }))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}))
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveSelfOrigin: vi.fn(async () => 'http://self.test'),
  resolveLocalDestination: vi.fn(async () => null)
}))

import {
  SELF_CALL_HEADER,
  isSelfCall,
  selfCallHeaders
} from '@/lib/proxy/self-call'
import { requestDestinationInvoice } from '@/lib/proxy/lnurl'

const url = new URL('http://127.0.0.1:3000/api/lud16/alice/cb?amount=1000')
const signed = (target: URL | string, headers = selfCallHeaders(url)) =>
  new Request(target, { headers })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('self-call proof', () => {
  it('accepts a request this instance signed for that exact URL', () => {
    expect(isSelfCall(signed(url))).toBe(true)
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
    expect(isSelfCall(new Request(fetched, { headers: init.headers }))).toBe(
      true
    )
  })

  it('accepts it on another host: only the path and query are bound', () => {
    expect(
      isSelfCall(
        signed('https://pay.example.com/api/lud16/alice/cb?amount=1000')
      )
    ).toBe(true)
  })

  it.each([
    ['another path', 'http://127.0.0.1:3000/api/lud16/bob/cb?amount=1000'],
    ['another query', 'http://127.0.0.1:3000/api/lud16/alice/cb?amount=2000']
  ])('rejects a proof replayed on %s', (_label, target) => {
    expect(isSelfCall(signed(target))).toBe(false)
  })

  it('rejects a request without the header, or with a forged one', () => {
    expect(isSelfCall(new Request(url))).toBe(false)
    expect(
      isSelfCall(
        signed(url, { [SELF_CALL_HEADER]: `${Date.now()}.${'0'.repeat(64)}` })
      )
    ).toBe(false)
    expect(isSelfCall(signed(url, { [SELF_CALL_HEADER]: 'garbage' }))).toBe(
      false
    )
    expect(
      isSelfCall(signed(url, { 'user-agent': 'LaWallet-LUD16-Proxy/1' }))
    ).toBe(false)
  })

  it('rejects a proof older than a minute', () => {
    vi.useFakeTimers()
    const headers = selfCallHeaders(url)
    vi.advanceTimersByTime(61_000)

    expect(isSelfCall(signed(url, headers))).toBe(false)
  })

  it('signs nothing and accepts nothing without a server secret', () => {
    const headers = selfCallHeaders(url)
    getConfig.mockReturnValue({ jwt: { secret: undefined } } as never)

    expect(selfCallHeaders(url)).toEqual({})
    expect(isSelfCall(signed(url, headers))).toBe(false)

    getConfig.mockImplementation(() => {
      throw new Error('config unavailable')
    })
    expect(selfCallHeaders(url)).toEqual({})
  })
})
