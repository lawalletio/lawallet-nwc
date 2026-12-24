import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestLnurlInvoice } from '@/lib/client/lnurl-invoice'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const LNURLP = 'https://example.com/.well-known/lnurlp/satoshi'
const CALLBACK = 'https://example.com/lnurl/cb'

afterEach(() => {
  vi.unstubAllGlobals()
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

/** `meta` answers the lnurlp URL, `callback` every other request. */
function stubRecipient(
  meta: Response | Record<string, unknown>,
  callback: () => Response = () => json({ pr: 'lnbc1never' })
) {
  return stubFetch(async (input: RequestInfo | URL) => {
    if (String(input) !== LNURLP) return callback()
    return meta instanceof Response
      ? meta
      : json({
          tag: 'payRequest',
          callback: CALLBACK,
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          ...meta
        })
  })
}

describe('requestLnurlInvoice', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses amount %s without contacting the recipient',
    async amount => {
      const fetchMock = stubRecipient({})

      await expect(requestLnurlInvoice(LNURLP, amount)).rejects.toThrow(
        'Enter an amount'
      )
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('reports the HTTP status of a recipient that does not exist', async () => {
    const fetchMock = stubRecipient(json({ status: 'ERROR' }, 404))

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow(
      'Recipient returned 404'
    )
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('refuses an endpoint that is not an LNURL-pay service and never calls its callback', async () => {
    const fetchMock = stubRecipient({ tag: 'withdrawRequest' })

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow(
      'Recipient is not a Lightning address'
    )
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('refuses an LNURL error answer that carries no tag', async () => {
    const fetchMock = stubRecipient(
      json({ status: 'ERROR', reason: 'User not found' })
    )

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('fails without calling a callback when the recipient answers with something that is not JSON', async () => {
    const fetchMock = stubRecipient(new Response('<html>502</html>'))

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    [9, 'below the minimum'],
    [51, 'above the maximum']
  ])(
    'refuses %s sats (%s) with the whole-sat range and requests no invoice',
    async amount => {
      // 9,500–50,999 msat: only 10..50 whole sats are inside the bounds.
      const fetchMock = stubRecipient({
        minSendable: 9500,
        maxSendable: 50_999
      })

      await expect(requestLnurlInvoice(LNURLP, amount)).rejects.toThrow(
        'Amount must be between 10 and 50 sats'
      )
      expect(fetchMock).toHaveBeenCalledOnce()
    }
  )

  it('accepts an amount exactly on the recipient bounds', async () => {
    stubRecipient({ minSendable: 10_000, maxSendable: 10_000 }, () =>
      json({ pr: 'lnbc1exact' })
    )

    await expect(requestLnurlInvoice(LNURLP, 10)).resolves.toEqual({
      paymentRequest: 'lnbc1exact',
      comment: null
    })
  })

  it('surfaces the reason of an ERROR answered with HTTP 200', async () => {
    stubRecipient({}, () =>
      json({ status: 'ERROR', reason: 'Wallet is offline' })
    )

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow(
      'Wallet is offline'
    )
  })

  it.each([
    ['an ERROR without a reason', { status: 'ERROR' }],
    ['an answer without an invoice', { status: 'OK' }],
    [
      'an ERROR that still carries an invoice',
      { status: 'ERROR', pr: 'lnbc1x' }
    ]
  ])('refuses %s', async (_label, body) => {
    stubRecipient({}, () => json(body))

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow(
      'Recipient refused the invoice request'
    )
  })

  it('fails when the callback answers with something that is not JSON', async () => {
    stubRecipient({}, () => new Response('<html>oops</html>'))

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow()
  })

  it('fails before any callback request when the callback is not a URL', async () => {
    const fetchMock = stubRecipient({ callback: 'not a url' })

    await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps the query the recipient put on its callback', async () => {
    const fetchMock = stubRecipient(
      { callback: `${CALLBACK}?session=abc` },
      () => json({ pr: 'lnbc1session' })
    )

    await requestLnurlInvoice(LNURLP, 21)

    const callback = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(callback.searchParams.get('session')).toBe('abc')
    expect(callback.searchParams.get('amount')).toBe('21000')
  })

  it('fails with the second refusal when the recipient rejects the request with and without the comment', async () => {
    const fetchMock = stubRecipient({ commentAllowed: 100 }, () =>
      json({ status: 'ERROR', reason: 'Wallet is offline' })
    )

    await expect(requestLnurlInvoice(LNURLP, 21, 'hola')).rejects.toThrow(
      'Wallet is offline'
    )
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('sends no comment when it is only whitespace', async () => {
    const fetchMock = stubRecipient({ commentAllowed: 100 }, () =>
      json({ pr: 'lnbc1plain' })
    )

    const invoice = await requestLnurlInvoice(LNURLP, 21, '   ')

    expect(invoice.comment).toBeNull()
    expect(
      new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.has('comment')
    ).toBe(false)
  })

  // BUG: LUD-06 step 7 — the wallet must verify that the invoice amount
  // equals the amount it requested. `pr` is returned undecoded, so the
  // recipient chooses what the payer is charged. Correct: reject.
  it.fails.each([
    ['more', 50_000],
    ['less', 1]
  ])(
    'refuses an invoice for %s than the requested amount',
    async (_label, invoiceSats) => {
      const { bolt11 } = signedInvoice({ sats: invoiceSats })
      stubRecipient({}, () => json({ pr: bolt11 }))

      await expect(requestLnurlInvoice(LNURLP, 100)).rejects.toThrow()
    }
  )

  // SUSPICIOUS (hardening, drop if plain-http callbacks are wanted): an https
  // recipient can point its callback at plain http, so the amount, the
  // comment and the returned invoice cross the network unprotected.
  // Correct: refuse a non-https, non-onion callback before requesting it.
  it.fails(
    'refuses a plain-http callback advertised by an https recipient',
    async () => {
      const fetchMock = stubRecipient(
        { callback: 'http://example.com/lnurl/cb' },
        () => json({ pr: 'lnbc1cleartext' })
      )

      await expect(requestLnurlInvoice(LNURLP, 21)).rejects.toThrow()
      expect(fetchMock).toHaveBeenCalledOnce()
    }
  )
})
