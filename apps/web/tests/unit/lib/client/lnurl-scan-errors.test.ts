import { afterEach, describe, expect, it, vi } from 'vitest'
import { bech32 } from 'bech32'
import {
  LnurlError,
  lnurlToHttpUrl,
  looksLikeLnurl,
  resolveLnurl,
  submitLnurlWithdraw
} from '@/lib/client/lnurl-scan'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const ENDPOINT = 'https://voucher.example/w/abc?tag=withdrawRequest'
const CALLBACK = 'https://voucher.example/w/abc/cb?session=1'

afterEach(() => {
  vi.unstubAllGlobals()
})

function encodeLnurl(url: string): string {
  return bech32.encode(
    'lnurl',
    bech32.toWords(new TextEncoder().encode(url)),
    2048
  )
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function withdrawBody(overrides: Record<string, unknown> = {}) {
  return {
    tag: 'withdrawRequest',
    callback: CALLBACK,
    k1: 'secret-k1',
    defaultDescription: 'Voucher',
    minWithdrawable: 1000,
    maxWithdrawable: 50_000,
    ...overrides
  }
}

async function rejection(promise: Promise<unknown>): Promise<LnurlError> {
  const err = await promise.then(
    () => new Error('resolved'),
    e => e
  )
  expect(err).toBeInstanceOf(LnurlError)
  return err as LnurlError
}

describe('lnurlToHttpUrl', () => {
  it.each(['javascript:alert(1)', 'ftp://example.com/x'])(
    'refuses a bech32 LNURL that decodes to %s',
    target => {
      expect(lnurlToHttpUrl(encodeLnurl(target))).toBeNull()
    }
  )

  it('refuses a corrupted bech32 LNURL', () => {
    expect(lnurlToHttpUrl('lnurl1notbech32')).toBeNull()
  })

  it('speaks http to an onion host with a port and https to everything else', () => {
    expect(lnurlToHttpUrl('keyauth://abcd.onion:8080/login?k1=1')).toBe(
      'http://abcd.onion:8080/login?k1=1'
    )
    expect(lnurlToHttpUrl('LNURLP://notonion.example/abcd.onion/pay')).toBe(
      'https://notonion.example/abcd.onion/pay'
    )
  })
})

describe('looksLikeLnurl', () => {
  it('recognises an http(s) URL that carries a k1 challenge', () => {
    expect(looksLikeLnurl('https://example.com/login?k1=abc')).toBe(true)
  })

  it('is false for a URL that cannot be parsed, and for other tags', () => {
    expect(looksLikeLnurl('https://example.com:port/')).toBe(false)
    expect(looksLikeLnurl('https://example.com/?tag=login')).toBe(false)
  })
})

describe('resolveLnurl', () => {
  it('makes no request for an LNURL that decodes to a non-http target', async () => {
    const fetchMock = stubFetch()

    await expect(
      resolveLnurl(encodeLnurl('javascript:alert(1)'))
    ).resolves.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports an endpoint that cannot be reached', async () => {
    stubFetch(async () => {
      throw new TypeError('Failed to fetch')
    })

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe('unreachable')
  })

  it('reports the HTTP status of a failing endpoint', async () => {
    stubFetch(async () => json({}, 503))

    const err = await rejection(resolveLnurl(ENDPOINT))

    expect(err.code).toBe('httpStatus')
    expect(err.status).toBe(503)
  })

  it('reports an answer that is not JSON as invalid instead of crashing', async () => {
    stubFetch(async () => new Response('<html>captive portal</html>'))

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe(
      'invalidResponse'
    )
  })

  it('reports an ERROR without a reason with its own code', async () => {
    stubFetch(async () => json({ status: 'ERROR' }))

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe('endpointError')
  })

  it('shows the service reason verbatim (no code) for an ERROR with one', async () => {
    stubFetch(async () => json({ status: 'ERROR', reason: 'Voucher spent' }))

    const err = await rejection(resolveLnurl(ENDPOINT))

    expect(err.message).toBe('Voucher spent')
    expect(err.code).toBeUndefined()
  })

  it.each([
    ['callback', { callback: undefined }],
    ['k1', { k1: '' }],
    ['a text callback', { callback: 42 }]
  ])('refuses a voucher without %s', async (_label, overrides) => {
    stubFetch(async () => json(withdrawBody(overrides)))

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe('missingFields')
  })

  it.each([
    ['zero', 0],
    ['negative', -5000],
    ['not a number', 'lots']
  ])('refuses a voucher whose maximum is %s', async (_label, max) => {
    stubFetch(async () => json(withdrawBody({ maxWithdrawable: max })))

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe('noAmount')
  })

  it('refuses a voucher worth less than one sat', async () => {
    stubFetch(async () =>
      json(withdrawBody({ minWithdrawable: 1, maxWithdrawable: 999 }))
    )

    expect((await rejection(resolveLnurl(ENDPOINT))).code).toBe('belowOneSat')
  })

  it('keeps the sat range inside the millisat bounds', async () => {
    stubFetch(async () =>
      json(withdrawBody({ minWithdrawable: 1500, maxWithdrawable: 9999 }))
    )

    const resolved = await resolveLnurl(ENDPOINT)

    expect(resolved).toMatchObject({
      kind: 'withdraw',
      params: { minWithdrawableSats: 2, maxWithdrawableSats: 9 }
    })
  })

  it('never offers a minimum above the maximum', async () => {
    stubFetch(async () =>
      json(
        withdrawBody({
          minWithdrawable: 80_000,
          maxWithdrawable: 5000,
          defaultDescription: 7
        })
      )
    )

    const resolved = await resolveLnurl(ENDPOINT)

    expect(resolved).toMatchObject({
      kind: 'withdraw',
      params: {
        minWithdrawableSats: 5,
        maxWithdrawableSats: 5,
        defaultDescription: '',
        host: 'voucher.example'
      }
    })
  })

  it('treats a missing minimum as zero', async () => {
    stubFetch(async () => json(withdrawBody({ minWithdrawable: undefined })))

    expect(await resolveLnurl(ENDPOINT)).toMatchObject({
      params: { minWithdrawableSats: 0, maxWithdrawableSats: 50 }
    })
  })
})

describe('submitLnurlWithdraw', () => {
  it('refuses an invalid callback URL without sending the invoice anywhere', async () => {
    const fetchMock = stubFetch()

    const err = await rejection(
      submitLnurlWithdraw('not a url', 'k1', 'lnbc1invoice')
    )

    expect(err.code).toBe('invalidCallback')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the callback query and adds k1 and the invoice', async () => {
    const fetchMock = stubFetch(async () => json({ status: 'OK' }))

    await submitLnurlWithdraw(CALLBACK, 'secret-k1', 'lnbc1invoice')

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(Object.fromEntries(url.searchParams)).toEqual({
      session: '1',
      k1: 'secret-k1',
      pr: 'lnbc1invoice'
    })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('reports a service that cannot be reached and does not resend the invoice', async () => {
    const fetchMock = stubFetch(async () => {
      throw new TypeError('Failed to fetch')
    })

    const err = await rejection(
      submitLnurlWithdraw(CALLBACK, 'k1', 'lnbc1invoice')
    )

    expect(err.code).toBe('withdrawUnreachable')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['no body', () => new Response('', { status: 502 })],
    [
      'an HTML body',
      () => new Response('<html>bad gateway</html>', { status: 502 })
    ],
    [
      'a blank reason',
      () => json({ reason: '  ', error: { message: '' } }, 502)
    ]
  ])('reports the HTTP status of a failure with %s', async (_label, answer) => {
    stubFetch(async () => answer())

    const err = await rejection(
      submitLnurlWithdraw(CALLBACK, 'k1', 'lnbc1invoice')
    )

    expect(err.code).toBe('withdrawStatus')
    expect(err.status).toBe(502)
  })

  it('reports an ERROR without a reason as rejected', async () => {
    stubFetch(async () => json({ status: 'ERROR' }))

    expect(
      (await rejection(submitLnurlWithdraw(CALLBACK, 'k1', 'lnbc1invoice')))
        .code
    ).toBe('rejected')
  })

  // BUG: LUD-03 accepts a withdraw only on `{status:"OK"}`. A 200 whose body
  // is not JSON (captive portal, proxy error page) or carries no status is
  // treated as accepted, so the claim screen waits for a payment that the
  // service never agreed to send. Correct: reject as an invalid response.
  it.fails.each([
    ['an HTML page', () => new Response('<html>Sign in to Wi-Fi</html>')],
    ['an empty object', () => json({})]
  ])(
    'does not treat a 200 answer with %s as an accepted withdraw',
    async (_label, answer) => {
      stubFetch(async () => answer())

      await expect(
        submitLnurlWithdraw(CALLBACK, 'k1', 'lnbc1invoice')
      ).rejects.toBeInstanceOf(LnurlError)
    }
  )
})
