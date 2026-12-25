import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LnurlError,
  resolveLnurl,
  submitLnurlWithdraw
} from '@/lib/client/lnurl-scan'
import {
  BoltcardPayError,
  payDisplayedInvoiceFromCard
} from '@/lib/client/boltcard-pay'

vi.mock('@/lib/client/lnurl-scan', () => {
  class LnurlError extends Error {
    constructor(
      message: string,
      readonly code?: string
    ) {
      super(message)
      this.name = 'LnurlError'
    }
  }
  return {
    LnurlError,
    resolveLnurl: vi.fn(),
    submitLnurlWithdraw: vi.fn()
  }
})

const BOLT11 = 'lnbc500n1displayedinvoice'
const CARD_URL = 'lnurlw://card.example/api/cards/1/scan?p=AA&c=BB'

function card(min = 1, max = 1_000_000) {
  return {
    kind: 'withdraw' as const,
    params: {
      callback: 'https://card.example/api/cards/1/scan/cb?p=AA&c=BB',
      k1: 'k',
      defaultDescription: '',
      minWithdrawableSats: min,
      maxWithdrawableSats: max,
      host: 'card.example'
    }
  }
}

async function failure(
  input: Partial<Parameters<typeof payDisplayedInvoiceFromCard>[0]> = {}
): Promise<BoltcardPayError> {
  const err = await payDisplayedInvoiceFromCard({
    cardUrl: CARD_URL,
    bolt11: BOLT11,
    amountSats: 500,
    ...input
  }).then(
    () => new Error('resolved'),
    e => e
  )
  expect(err).toBeInstanceOf(BoltcardPayError)
  return err as BoltcardPayError
}

beforeEach(() => {
  vi.mocked(resolveLnurl).mockReset()
  vi.mocked(submitLnurlWithdraw).mockReset()
  vi.mocked(submitLnurlWithdraw).mockResolvedValue(undefined)
})

describe('payDisplayedInvoiceFromCard', () => {
  it.each([
    ['no invoice on screen', { bolt11: '' }],
    ['a zero amount', { amountSats: 0 }],
    ['a negative amount', { amountSats: -1 }]
  ])('does not contact the card with %s', async (_label, input) => {
    const err = await failure(input)

    expect(err.code).toBe('noInvoice')
    expect(resolveLnurl).not.toHaveBeenCalled()
    expect(submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('charges nothing when the tag holds no LNURL at all', async () => {
    vi.mocked(resolveLnurl).mockResolvedValue(null)

    expect((await failure()).code).toBe('notBoltcard')
    expect(submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('reports an unexpected failure reaching the card as unreachable', async () => {
    vi.mocked(resolveLnurl).mockRejectedValue(new TypeError('boom'))

    const err = await failure()

    expect(err.code).toBe('unreachable')
    expect(submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('reports a card with less than one sat available as unable to pay', async () => {
    vi.mocked(resolveLnurl).mockRejectedValue(
      new LnurlError('Withdrawable amount is below 1 sat', 'belowOneSat')
    )

    expect((await failure()).code).toBe('cannotPay')
  })

  it('keeps the card service message and the original error for any other scan failure', async () => {
    const cause = new LnurlError('Card is disabled')
    vi.mocked(resolveLnurl).mockRejectedValue(cause)

    const err = await failure()

    expect(err.message).toBe('Card is disabled')
    expect(err.code).toBeUndefined()
    expect(err.cause).toBe(cause)
  })

  it('reports the card limit and the invoice amount when the invoice is above the maximum', async () => {
    vi.mocked(resolveLnurl).mockResolvedValue(card(1, 499))

    const err = await failure()

    expect(err.code).toBe('aboveMax')
    expect(err.limits).toEqual({ limitSats: 499, amountSats: 500 })
    expect(submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('reports the card minimum when the invoice is below it', async () => {
    vi.mocked(resolveLnurl).mockResolvedValue(card(501, 1000))

    const err = await failure()

    expect(err.code).toBe('belowMin')
    expect(err.limits).toEqual({ limitSats: 501, amountSats: 500 })
    expect(submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('charges an invoice that sits exactly on the card limits', async () => {
    vi.mocked(resolveLnurl).mockResolvedValue(card(500, 500))

    await payDisplayedInvoiceFromCard({
      cardUrl: CARD_URL,
      bolt11: BOLT11,
      amountSats: 500
    })

    expect(submitLnurlWithdraw).toHaveBeenCalledExactlyOnceWith(
      'https://card.example/api/cards/1/scan/cb?p=AA&c=BB',
      'k',
      BOLT11
    )
  })

  it('reports an unexpected callback failure as rejected and submits the invoice only once', async () => {
    vi.mocked(resolveLnurl).mockResolvedValue(card())
    vi.mocked(submitLnurlWithdraw).mockRejectedValue(new TypeError('boom'))

    const err = await failure()

    expect(err.code).toBe('rejected')
    expect(submitLnurlWithdraw).toHaveBeenCalledOnce()
  })

  it('keeps the original callback error as the cause', async () => {
    const cause = new LnurlError('Could not reach the withdraw service')
    vi.mocked(resolveLnurl).mockResolvedValue(card())
    vi.mocked(submitLnurlWithdraw).mockRejectedValue(cause)

    const err = await failure()

    expect(err.cause).toBe(cause)
    expect(submitLnurlWithdraw).toHaveBeenCalledOnce()
  })
})
