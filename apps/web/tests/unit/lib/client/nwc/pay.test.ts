import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Nip47NetworkError,
  Nip47PublishError,
  Nip47ReplyTimeoutError,
  Nip47ResponseDecodingError,
  Nip47ResponseValidationError,
  Nip47WalletError
} from '@getalby/sdk'

const { walletPay, getNwcClient } = vi.hoisted(() => ({
  walletPay: vi.fn(),
  getNwcClient: vi.fn()
}))

vi.mock('@/lib/client/nwc/nwc-client', () => ({ getNwcClient }))

import {
  PaymentInputError,
  pay,
  payInvoice,
  payLnurl,
  payQuotedInvoice,
  quotePayment
} from '@/lib/client/nwc/pay'
import { nwcErrorKind } from '@/lib/client/nwc/errors'
import {
  parseDestination,
  type ParsedDestination
} from '@/lib/client/nwc/parse-destination'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const NWC = 'nostr+walletconnect://abc?relay=wss://r.example&secret=def'
const LNURLP = 'https://example.com/.well-known/lnurlp/satoshi'
const CALLBACK = 'https://example.com/lnurl/cb'
const ADDRESS: ParsedDestination = {
  kind: 'lnurl-pay',
  address: 'satoshi@example.com',
  username: 'satoshi',
  host: 'example.com',
  lnurlpUrl: LNURLP
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

/** LUD-06 recipient: metadata on the lnurlp URL, `callbackBody` on the callback. */
function stubRecipient(
  callbackBody: unknown,
  meta: Record<string, unknown> = {}
) {
  return stubFetch(async (input: RequestInfo | URL) =>
    String(input) === LNURLP
      ? json({
          tag: 'payRequest',
          callback: CALLBACK,
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          ...meta
        })
      : json(callbackBody)
  )
}

beforeEach(() => {
  walletPay.mockReset()
  getNwcClient.mockReset()
  getNwcClient.mockResolvedValue({ payInvoice: walletPay })
  walletPay.mockResolvedValue({ preimage: 'aa'.repeat(32), fees_paid: 2999 })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('payInvoice', () => {
  it('pays the given invoice and reports the fee in whole sats', async () => {
    const result = await payInvoice(NWC, 'lnbc1invoice')

    expect(getNwcClient).toHaveBeenCalledWith(NWC)
    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: 'lnbc1invoice',
      amount: undefined
    })
    expect(result).toEqual({ preimage: 'aa'.repeat(32), feesPaidSats: 2 })
  })

  it('sends the amount in millisats for a zero-amount invoice', async () => {
    await payInvoice(NWC, 'lnbc1invoice', 21)
    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: 'lnbc1invoice',
      amount: 21_000
    })
  })

  it('reports no fee when the wallet does not return one', async () => {
    walletPay.mockResolvedValue({ preimage: 'bb'.repeat(32) })
    expect((await payInvoice(NWC, 'lnbc1invoice')).feesPaidSats).toBe(0)
  })

  it.each([
    ['INSUFFICIENT_BALANCE', 'insufficient balance'],
    ['QUOTA_EXCEEDED', 'budget exceeded'],
    ['PAYMENT_FAILED', 'invoice expired']
  ])(
    'surfaces the wallet refusal %s with its own code and message',
    async (code, message) => {
      const refusal = new Nip47WalletError(message, code)
      walletPay.mockRejectedValue(refusal)

      const err = await payInvoice(NWC, 'lnbc1invoice').catch(e => e)

      expect(err).toBe(refusal)
      expect(err.code).toBe(code)
      // Not a transport problem: the UI shows the wallet's own words.
      expect(nwcErrorKind(err)).toBeNull()
      expect(walletPay).toHaveBeenCalledOnce()
    }
  )

  it('reports an unreachable relay as a relay problem and does not pay again by itself', async () => {
    walletPay.mockRejectedValue(
      new Nip47PublishError(
        'failed to publish: AggregateError: All promises were rejected',
        'INTERNAL'
      )
    )

    const err = await payInvoice(NWC, 'lnbc1invoice').catch(e => e)

    expect(nwcErrorKind(err)).toBe('relayOffline')
    expect(walletPay).toHaveBeenCalledOnce()
  })

  it('fails without paying when the wallet connection cannot be opened', async () => {
    getNwcClient.mockRejectedValue(
      new Nip47NetworkError('failed to connect to any relay', 'OTHER')
    )

    await expect(payInvoice(NWC, 'lnbc1invoice')).rejects.toThrow(
      'failed to connect to any relay'
    )
    expect(walletPay).not.toHaveBeenCalled()
  })

  it('keeps a reply timeout distinguishable from a wallet refusal and never retries it', async () => {
    const timeout = new Nip47ReplyTimeoutError(
      'reply timeout: event 1234',
      'INTERNAL'
    )
    walletPay.mockRejectedValue(timeout)

    const err = await payInvoice(NWC, 'lnbc1invoice').catch(e => e)

    expect(err).toBe(timeout)
    expect(nwcErrorKind(err)).toBe('timeout')
    // The payment may still settle: one attempt only.
    expect(walletPay).toHaveBeenCalledOnce()
  })

  it('never reports a payment as made when the wallet reply cannot be read', async () => {
    walletPay.mockRejectedValue(
      new Nip47ResponseDecodingError(
        'failed to deserialize response',
        'INTERNAL'
      )
    )

    await expect(payInvoice(NWC, 'lnbc1invoice')).rejects.toBeInstanceOf(
      Nip47ResponseDecodingError
    )
    expect(walletPay).toHaveBeenCalledOnce()
  })

  // BUG: a wallet that never answers, or whose answer cannot be read, may
  // still have paid. payInvoice rejects with the same plain error channel as
  // a refused payment (no "outcome unknown" marker), and the send screen
  // answers every rejection with "payment failed" and a live Pay button.
  // Correct: the result or the rejection says the outcome is unknown.
  for (const [label, error] of [
    [
      'a reply timeout',
      new Nip47ReplyTimeoutError('reply timeout: event 1234', 'INTERNAL')
    ],
    [
      'an unreadable reply',
      new Nip47ResponseDecodingError(
        'failed to deserialize response',
        'INTERNAL'
      )
    ],
    [
      'a reply that fails validation',
      new Nip47ResponseValidationError(
        'response from NWC failed validation: {}',
        'INTERNAL'
      )
    ]
  ] as const) {
    it.fails(
      `reports ${label} as an unknown outcome, not as a failed payment`,
      async () => {
        walletPay.mockRejectedValue(error)

        const outcome = await payInvoice(NWC, 'lnbc1invoice').then(
          r => r as unknown as Record<string, unknown>,
          e => e as Record<string, unknown>
        )

        const marker = [
          outcome.name,
          outcome.code,
          outcome.status,
          outcome.outcome
        ].join(' ')
        expect(marker).toMatch(/unknown|pending/i)
      }
    )
  }
})

describe('pay', () => {
  it('pays an invoice for the amount it encodes and ignores a typed amount', async () => {
    const { bolt11 } = signedInvoice({ sats: 1500 })

    await pay(NWC, parseDestination(bolt11), 99)

    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: bolt11,
      amount: undefined
    })
  })

  it('pays a zero-amount invoice for the amount the user entered', async () => {
    const { bolt11 } = signedInvoice({ sats: null })

    await pay(NWC, parseDestination(bolt11), 250)

    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: bolt11,
      amount: 250_000
    })
  })

  it.each([null, 0, -5])(
    'refuses a zero-amount invoice with amount %s before reaching the wallet',
    async amount => {
      const { bolt11 } = signedInvoice({ sats: null })

      const err = await pay(NWC, parseDestination(bolt11), amount).catch(e => e)

      expect(err).toBeInstanceOf(PaymentInputError)
      expect(err.code).toBe('zeroAmountInvoice')
      expect(getNwcClient).not.toHaveBeenCalled()
    }
  )

  it.each([null, 0, -1])(
    'refuses a Lightning address payment with amount %s before any request',
    async amount => {
      const fetchMock = stubRecipient({ pr: 'lnbc1never' })

      const err = await pay(NWC, ADDRESS, amount).catch(e => e)

      expect(err).toBeInstanceOf(PaymentInputError)
      expect(err.code).toBe('amountRequired')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(walletPay).not.toHaveBeenCalled()
    }
  )

  it('pays the invoice the Lightning address minted for the amount and comment', async () => {
    const { bolt11 } = signedInvoice({ sats: 100 })
    const fetchMock = stubRecipient({ pr: bolt11 }, { commentAllowed: 50 })

    const result = await pay(NWC, ADDRESS, 100, 'gracias')

    const callback = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(callback.searchParams.get('amount')).toBe('100000')
    expect(callback.searchParams.get('comment')).toBe('gracias')
    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: bolt11,
      amount: undefined
    })
    expect(result.preimage).toBe('aa'.repeat(32))
  })

  it('pays nothing when the recipient answers the invoice request with an error', async () => {
    stubRecipient({
      status: 'ERROR',
      reason: 'Recipient is not accepting sats'
    })

    await expect(pay(NWC, ADDRESS, 100)).rejects.toThrow(
      'Recipient is not accepting sats'
    )
    expect(walletPay).not.toHaveBeenCalled()
  })

  it('pays nothing when the amount is outside what the recipient accepts', async () => {
    const fetchMock = stubRecipient(
      { pr: 'lnbc1never' },
      { minSendable: 10_000, maxSendable: 50_000 }
    )

    await expect(pay(NWC, ADDRESS, 100)).rejects.toThrow(
      'Amount must be between 10 and 50 sats'
    )
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(walletPay).not.toHaveBeenCalled()
  })

  it('refuses to pay an npub', async () => {
    const err = await pay(
      NWC,
      { kind: 'npub', npub: `npub1${'q'.repeat(58)}` },
      100
    ).catch(e => e)

    expect(err).toBeInstanceOf(PaymentInputError)
    expect(err.code).toBe('npubUnsupported')
    expect(walletPay).not.toHaveBeenCalled()
  })
})

describe('payLnurl', () => {
  // BUG: LUD-06 step 7 requires the wallet to check that the returned
  // invoice is for the amount it asked for. Neither requestLnurlInvoice nor
  // payLnurl decodes `pr`, so a recipient can answer a 100 sat request with
  // a 50,000 sat invoice and it is paid. Correct: reject, wallet not called.
  it.fails(
    'refuses to pay an LNURL invoice for more than the requested amount',
    async () => {
      const { bolt11 } = signedInvoice({ sats: 50_000 })
      stubRecipient({ pr: bolt11 })

      await payLnurl(NWC, { lnurlpUrl: LNURLP }, 100).catch(() => {})

      expect(walletPay).not.toHaveBeenCalled()
    }
  )
})

describe('quotePayment', () => {
  it('quotes an invoice without touching the network or the wallet', async () => {
    const fetchMock = stubRecipient({})
    const { bolt11 } = signedInvoice({ sats: 1500, expirySeconds: 600 })
    const destination = parseDestination(bolt11)

    const quote = await quotePayment(destination, null)

    expect(quote).toMatchObject({
      paymentRequest: bolt11,
      amountSats: 1500,
      payAmountSats: undefined,
      feeSats: null,
      feeQuoteStatus: 'unavailable',
      comment: null
    })
    expect(quote.expiresAt).toBe(
      destination.kind === 'invoice' ? destination.expiresAt : -1
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getNwcClient).not.toHaveBeenCalled()
  })

  it('carries the typed amount for a zero-amount invoice', async () => {
    const { bolt11 } = signedInvoice({ sats: null })

    const quote = await quotePayment(parseDestination(bolt11), 300)

    expect(quote.amountSats).toBe(300)
    expect(quote.payAmountSats).toBe(300)
  })

  it('refuses to quote a zero-amount invoice with no amount', async () => {
    const { bolt11 } = signedInvoice({ sats: null })

    await expect(
      quotePayment(parseDestination(bolt11), null)
    ).rejects.toMatchObject({ code: 'zeroAmountInvoice' })
  })

  it('quotes a Lightning address with the invoice the recipient minted', async () => {
    const { bolt11 } = signedInvoice({ sats: 100, expirySeconds: 900 })
    stubRecipient({ pr: bolt11 }, { commentAllowed: 20 })
    const minted = parseDestination(bolt11)

    const quote = await quotePayment(ADDRESS, 100, ' hola ')

    expect(quote.paymentRequest).toBe(bolt11)
    expect(quote.amountSats).toBe(100)
    expect(quote.payAmountSats).toBeUndefined()
    expect(quote.expiresAt).toBe(
      minted.kind === 'invoice' ? minted.expiresAt : -1
    )
    expect(quote.comment).toBe('hola')
    expect(getNwcClient).not.toHaveBeenCalled()
  })

  it('refuses to quote when the recipient returns something that is not an invoice', async () => {
    stubRecipient({ pr: 'definitely-not-bolt11' })

    await expect(quotePayment(ADDRESS, 100)).rejects.toMatchObject({
      name: 'DestinationParseError'
    })
  })

  it.each([null, 0])(
    'refuses to quote a Lightning address with amount %s',
    async amount => {
      const fetchMock = stubRecipient({ pr: 'lnbc1never' })

      await expect(quotePayment(ADDRESS, amount)).rejects.toMatchObject({
        code: 'amountRequired'
      })
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('refuses to quote an npub', async () => {
    await expect(
      quotePayment({ kind: 'npub', npub: `npub1${'q'.repeat(58)}` }, 100)
    ).rejects.toMatchObject({ code: 'npubUnsupported' })
  })
})

describe('payQuotedInvoice', () => {
  it('pays exactly the quoted invoice and does not ask the recipient for a new one', async () => {
    const { bolt11 } = signedInvoice({ sats: 100 })
    const fetchMock = stubRecipient({ pr: bolt11 })
    const quote = await quotePayment(ADDRESS, 100)
    fetchMock.mockClear()

    await payQuotedInvoice(NWC, quote)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: bolt11,
      amount: undefined
    })
  })

  it('pays a quoted zero-amount invoice for the quoted amount', async () => {
    const { bolt11 } = signedInvoice({ sats: null })
    const quote = await quotePayment(parseDestination(bolt11), 300)

    await payQuotedInvoice(NWC, quote)

    expect(walletPay).toHaveBeenCalledExactlyOnceWith({
      invoice: bolt11,
      amount: 300_000
    })
  })
})
