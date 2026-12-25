import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestLnurlInvoice } from '@/lib/client/lnurl-invoice'
import { payLnurl, quotePayment } from '@/lib/client/nwc/pay'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const payInvoice = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  getNwcClient: async () => ({ payInvoice })
}))

const { bolt11: INVOICE, preimage: PREIMAGE } = signedInvoice({ sats: 21 })

const LNURLP_URL = 'https://example.com/.well-known/lnurlp/satoshi'
const CALLBACK = 'https://example.com/lnurl/cb'

afterEach(() => {
  vi.unstubAllGlobals()
  payInvoice.mockReset()
})

function metadata(commentAllowed?: number) {
  return {
    tag: 'payRequest',
    callback: CALLBACK,
    minSendable: 1000,
    maxSendable: 100_000_000,
    ...(commentAllowed === undefined ? {} : { commentAllowed })
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

describe('requestLnurlInvoice', () => {
  it('sends a comment truncated to the advertised budget', async () => {
    const fetchMock = stubFetch(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === LNURLP_URL) return jsonResponse(metadata(5))
      return jsonResponse({ pr: INVOICE })
    })

    const invoice = await requestLnurlInvoice(LNURLP_URL, 21, 'hello world')

    expect(invoice).toEqual({
      paymentRequest: INVOICE,
      comment: 'hello'
    })
    const callback = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(callback.searchParams.get('amount')).toBe('21000')
    expect(callback.searchParams.get('comment')).toBe('hello')
  })

  it('omits the comment when the recipient does not advertise one', async () => {
    const fetchMock = stubFetch(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === LNURLP_URL) return jsonResponse(metadata())
      return jsonResponse({ pr: INVOICE })
    })

    const invoice = await requestLnurlInvoice(LNURLP_URL, 21, 'thanks')

    expect(invoice.comment).toBeNull()
    const callback = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(callback.searchParams.has('comment')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('omits the comment when commentAllowed is 0', async () => {
    const fetchMock = stubFetch(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === LNURLP_URL) return jsonResponse(metadata(0))
      return jsonResponse({ pr: INVOICE })
    })

    const invoice = await requestLnurlInvoice(LNURLP_URL, 21, 'thanks')

    expect(invoice.comment).toBeNull()
    const callback = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(callback.searchParams.has('comment')).toBe(false)
  })

  it('retries without the comment when the recipient rejects it', async () => {
    const fetchMock = stubFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.href === LNURLP_URL) return jsonResponse(metadata(200))
      if (url.searchParams.has('comment')) {
        return jsonResponse(
          { status: 'ERROR', reason: 'comments are disabled' },
          400
        )
      }
      return jsonResponse({ pr: INVOICE })
    })

    const invoice = await requestLnurlInvoice(LNURLP_URL, 21, 'thanks')

    expect(invoice).toEqual({
      paymentRequest: INVOICE,
      comment: null
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const retried = new URL(String(fetchMock.mock.calls[2]?.[0]))
    expect(retried.searchParams.has('comment')).toBe(false)
    expect(retried.searchParams.get('amount')).toBe('21000')
  })

  it('does not retry a callback failure that had no comment', async () => {
    stubFetch(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === LNURLP_URL) return jsonResponse(metadata(0))
      return jsonResponse({ status: 'ERROR', reason: 'amount too small' }, 400)
    })

    await expect(requestLnurlInvoice(LNURLP_URL, 21, 'thanks')).rejects.toThrow(
      'amount too small'
    )
  })

  it('reports the status when a refusal carries no reason', async () => {
    stubFetch(async (input: RequestInfo | URL) =>
      String(input).startsWith(CALLBACK)
        ? new Response('Bad gateway', { status: 502 })
        : jsonResponse(metadata())
    )

    await expect(requestLnurlInvoice(LNURLP_URL, 100)).rejects.toThrow(
      'Recipient callback returned 502'
    )
  })

  describe.each([
    ['more than was asked for', () => signedInvoice({ sats: 22 }).bolt11],
    ['less', () => signedInvoice({ sats: 20 }).bolt11],
    ['part of a sat more', () => signedInvoice({ msats: '21001' }).bolt11],
    ['no set amount', () => signedInvoice({ sats: null }).bolt11],
    ['nothing we can read', () => 'lnbc1nonsense']
  ])('when the recipient answers with an invoice for %s', (_label, invoice) => {
    const refusal =
      'Recipient did not return an invoice for 21 sats. Nothing was paid.'

    beforeEach(() => {
      const pr = invoice()
      stubFetch(async (input: RequestInfo | URL) =>
        jsonResponse(String(input) === LNURLP_URL ? metadata(5) : { pr })
      )
    })

    it('does not hand it over, with or without a comment', async () => {
      await expect(requestLnurlInvoice(LNURLP_URL, 21)).rejects.toThrow(refusal)
      await expect(requestLnurlInvoice(LNURLP_URL, 21, 'hi')).rejects.toThrow(
        refusal
      )
    })

    it('does not pay it', async () => {
      await expect(
        payLnurl('nwc', { lnurlpUrl: LNURLP_URL }, 21)
      ).rejects.toThrow(refusal)
      expect(payInvoice).not.toHaveBeenCalled()
    })

    it('has no quote to confirm', async () => {
      await expect(
        quotePayment(
          { kind: 'lnurl-pay', lnurlpUrl: LNURLP_URL, address: null } as never,
          21
        )
      ).rejects.toThrow(refusal)
    })
  })

  it('pays an invoice for the amount that was asked for', async () => {
    stubFetch(async (input: RequestInfo | URL) =>
      jsonResponse(String(input) === LNURLP_URL ? metadata() : { pr: INVOICE })
    )
    payInvoice.mockResolvedValue({ preimage: PREIMAGE, fees_paid: 1000 })

    await expect(
      payLnurl('nwc', { lnurlpUrl: LNURLP_URL }, 21)
    ).resolves.toEqual({ preimage: PREIMAGE, feesPaidSats: 1 })
    expect(payInvoice).toHaveBeenCalledWith({
      invoice: INVOICE,
      amount: undefined
    })
  })
})
