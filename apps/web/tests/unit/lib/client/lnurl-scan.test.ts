import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { bech32 } from 'bech32'
import {
  isWithdrawAnswerLost,
  lnurlToHttpUrl,
  looksLikeLnurl,
  resolveLnurl,
  submitLnurlWithdraw,
  LnurlError
} from '@/lib/client/lnurl-scan'
import { stubFetch } from '@/tests/helpers/stub-fetch'

function encodeLnurl(url: string): string {
  const words = bech32.toWords(new TextEncoder().encode(url))
  return bech32.encode('lnurl', words, 2048)
}

function mockFetchOnce(body: unknown, ok = true, status = 200) {
  return stubFetch(async () => ({
    ok,
    status,
    json: async () => body
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('lnurlToHttpUrl', () => {
  it('decodes a bech32 lnurl1 to its https URL', () => {
    const url = 'https://example.com/lnurl/withdraw?tag=withdrawRequest'
    expect(lnurlToHttpUrl(encodeLnurl(url))).toBe(url)
  })

  it('maps lnurlw:// to https', () => {
    expect(lnurlToHttpUrl('lnurlw://example.com/wd?k1=abc')).toBe(
      'https://example.com/wd?k1=abc'
    )
  })

  it('maps a .onion pseudo-scheme host to http', () => {
    expect(lnurlToHttpUrl('lnurlw://abcd.onion/wd')).toBe(
      'http://abcd.onion/wd'
    )
  })

  it('strips a lightning: prefix', () => {
    const url = 'https://example.com/lnurl?tag=payRequest'
    expect(lnurlToHttpUrl(`lightning:${encodeLnurl(url)}`)).toBe(url)
  })

  it('passes a plain http(s) URL through', () => {
    expect(lnurlToHttpUrl('https://example.com/x?tag=withdrawRequest')).toBe(
      'https://example.com/x?tag=withdrawRequest'
    )
  })

  it('returns null for non-LNURL inputs', () => {
    expect(lnurlToHttpUrl('lnbc1abcdef')).toBeNull()
    expect(lnurlToHttpUrl('satoshi@example.com')).toBeNull()
    expect(lnurlToHttpUrl('')).toBeNull()
  })
})

describe('looksLikeLnurl', () => {
  it('is true for lnurl1 / pseudo-schemes / tagged URLs', () => {
    expect(looksLikeLnurl(encodeLnurl('https://x.com/a'))).toBe(true)
    expect(looksLikeLnurl('lnurlw://x.com/wd')).toBe(true)
    expect(looksLikeLnurl('https://x.com/a?tag=withdrawRequest')).toBe(true)
    expect(looksLikeLnurl('https://x.com/a?tag=payRequest')).toBe(true)
    expect(looksLikeLnurl('https://x.com/a?k1=deadbeef')).toBe(true)
  })

  it('is false for plain websites, addresses, and invoices', () => {
    expect(looksLikeLnurl('https://example.com/blog/post')).toBe(false)
    expect(looksLikeLnurl('satoshi@example.com')).toBe(false)
    expect(looksLikeLnurl('lnbc1abcdef')).toBe(false)
    expect(looksLikeLnurl('not a url')).toBe(false)
  })
})

describe('merchant-terminal URL with a lightning query param', () => {
  const lnurl =
    'LNURL1DP68GURN8GHJ7CNVD9HXKTNNWCHJUAM9D3KZ66MWDAMKUTMVDE6HYMRS9AKKZUMF0FJSZUVQG3'
  const blink = `https://terminal.blinkbtc.com/MASIZE?LIGHTNING=${lnurl}`
  const decoded = lnurlToHttpUrl(lnurl)

  it('unwraps the uppercase LIGHTNING param (Blink terminal)', () => {
    expect(decoded).toMatch(/^https:\/\//)
    expect(looksLikeLnurl(blink)).toBe(true)
    expect(lnurlToHttpUrl(blink)).toBe(decoded)
  })

  it('unwraps a lowercase lightning param', () => {
    const url = `https://pos.example.com/x?foo=1&lightning=${lnurl.toLowerCase()}`
    expect(looksLikeLnurl(url)).toBe(true)
    expect(lnurlToHttpUrl(url)).toBe(decoded)
  })

  it('leaves URLs without an LNURL lightning param unchanged', () => {
    const plain = 'https://terminal.blinkbtc.com/MASIZE'
    expect(looksLikeLnurl(plain)).toBe(false)
    expect(lnurlToHttpUrl(plain)).toBe(plain)
    const notLnurl = 'https://x.com/a?lightning=hello'
    expect(looksLikeLnurl(notLnurl)).toBe(false)
    expect(lnurlToHttpUrl(notLnurl)).toBe(notLnurl)
  })
})

describe('resolveLnurl', () => {
  it('classifies a withdrawRequest and converts msat→sat', async () => {
    mockFetchOnce({
      tag: 'withdrawRequest',
      callback: 'https://example.com/wd/callback',
      k1: 'secret-k1',
      defaultDescription: 'Voucher #1',
      minWithdrawable: 2000,
      maxWithdrawable: 50000
    })

    const resolved = await resolveLnurl('lnurlw://example.com/wd')
    expect(resolved).toEqual({
      kind: 'withdraw',
      params: {
        callback: 'https://example.com/wd/callback',
        k1: 'secret-k1',
        defaultDescription: 'Voucher #1',
        minWithdrawableSats: 2,
        maxWithdrawableSats: 50,
        host: 'example.com'
      }
    })
  })

  it('classifies a payRequest and returns the endpoint URL', async () => {
    mockFetchOnce({
      tag: 'payRequest',
      callback: 'https://example.com/pay/cb',
      minSendable: 1000,
      maxSendable: 100000
    })

    const resolved = await resolveLnurl(
      'https://example.com/lnurl/pay?tag=payRequest'
    )
    expect(resolved).toEqual({
      kind: 'pay',
      lnurlpUrl: 'https://example.com/lnurl/pay?tag=payRequest'
    })
  })

  it('returns null (no fetch) for a non-LNURL input', async () => {
    const fetchMock = stubFetch()
    expect(await resolveLnurl('lnbc1abc')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws on an ERROR status response', async () => {
    mockFetchOnce({ status: 'ERROR', reason: 'gone' })
    await expect(
      resolveLnurl('lnurlw://example.com/wd')
    ).rejects.toBeInstanceOf(LnurlError)
  })

  it('throws on an unsupported tag', async () => {
    mockFetchOnce({ tag: 'channelRequest' })
    await expect(resolveLnurl('lnurlw://example.com/wd')).rejects.toThrow(
      /unsupported/i
    )
  })

  it('throws when a withdraw voucher has no withdrawable amount', async () => {
    mockFetchOnce({
      tag: 'withdrawRequest',
      callback: 'https://example.com/cb',
      k1: 'k',
      maxWithdrawable: 0
    })
    await expect(
      resolveLnurl('lnurlw://example.com/wd')
    ).rejects.toBeInstanceOf(LnurlError)
  })
})

describe('submitLnurlWithdraw', () => {
  it('posts k1 + pr to the callback and resolves on OK', async () => {
    const fetchMock = stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'OK' })
    }))

    await submitLnurlWithdraw(
      'https://example.com/cb?voucher=1',
      'my-k1',
      'lnbc1invoice'
    )

    const calledUrl = fetchMock.mock.calls[0][0] as string
    const u = new URL(calledUrl)
    expect(u.searchParams.get('k1')).toBe('my-k1')
    expect(u.searchParams.get('pr')).toBe('lnbc1invoice')
    expect(u.searchParams.get('voucher')).toBe('1')
  })

  it('throws with the service reason on ERROR', async () => {
    mockFetchOnce({ status: 'ERROR', reason: 'already claimed' })
    await expect(
      submitLnurlWithdraw('https://example.com/cb', 'k', 'lnbc1')
    ).rejects.toThrow(/already claimed/)
  })

  it('throws on a non-ok HTTP status', async () => {
    mockFetchOnce(null, false, 502)
    await expect(
      submitLnurlWithdraw('https://example.com/cb', 'k', 'lnbc1')
    ).rejects.toBeInstanceOf(LnurlError)
  })

  // Whether the service refused the invoice, or may have taken it.
  it.each([
    ['a gateway page', 502, null, true],
    ['a 500 with a message', 500, { error: { message: 'boom' } }, true],
    ['a timeout (408)', 408, { error: { message: 'Request timeout' } }, true],
    ['a 200 that is neither OK nor ERROR', 200, {}, true],
    ['a refusal', 200, { status: 'ERROR', reason: 'Used' }, false],
    [
      'a refusal sent as a 500',
      500,
      { status: 'ERROR', reason: 'Used' },
      false
    ],
    ['a 4xx', 404, null, false]
  ])(
    'tells a lost answer from a refusal: %s',
    async (_case, code, body, lost) => {
      mockFetchOnce(body, code < 400, code)
      const err = await submitLnurlWithdraw(
        'https://example.com/cb',
        'k',
        'lnbc1'
      ).catch(e => e)
      expect(err).toBeInstanceOf(LnurlError)
      expect(isWithdrawAnswerLost(err)).toBe(lost)
    }
  )

  it('gives up on a service that never answers, and does not call it a refusal', async () => {
    const clock = new AbortController()
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(clock.signal)
    stubFetch(
      (_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason))
        )
    )
    const sent = submitLnurlWithdraw(
      'https://example.com/cb',
      'k',
      'lnbc1'
    ).catch(e => e)

    clock.abort()

    expect(isWithdrawAnswerLost(await sent)).toBe(true)
    expect(timeout).toHaveBeenCalledWith(60_000)
    timeout.mockRestore()
  })

  it('surfaces an API error message from a non-ok callback', async () => {
    mockFetchOnce(
      { success: false, error: { message: 'Card is blocked' } },
      false,
      400
    )
    await expect(
      submitLnurlWithdraw('https://example.com/cb', 'k', 'lnbc1')
    ).rejects.toThrow(/Card is blocked/)
  })
})
