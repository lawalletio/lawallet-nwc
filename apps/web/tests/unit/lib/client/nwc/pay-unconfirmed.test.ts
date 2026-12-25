import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Nip47NetworkError,
  Nip47ReplyTimeoutError,
  Nip47WalletError
} from '@getalby/sdk'
import { signedInvoice } from '@/tests/helpers/bolt11'

const wallet = vi.hoisted(() => ({
  payInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))
const getNwcClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/nwc/nwc-client', () => ({ getNwcClient }))

import { payInvoice } from '@/lib/client/nwc/pay'

const NWC = 'nostr+walletconnect://payer'
const timeout = () => new Nip47ReplyTimeoutError('reply timeout: x', 'INTERNAL')
const refusal = (code: string) => new Nip47WalletError(`wallet: ${code}`, code)
const UNCONFIRMED = { name: 'PaymentUnconfirmedError' }

let invoice: ReturnType<typeof signedInvoice>
const pay = (nwc = NWC) => payInvoice(nwc, invoice.bolt11)

beforeEach(() => {
  invoice = signedInvoice()
  wallet.payInvoice.mockReset()
  wallet.lookupInvoice.mockReset()
  getNwcClient.mockReset().mockResolvedValue(wallet)
})

describe('payInvoice', () => {
  it('returns what the wallet answered, without a lookup', async () => {
    wallet.payInvoice.mockResolvedValue({ preimage: 'ab', fees_paid: 2500 })

    await expect(pay()).resolves.toEqual({ preimage: 'ab', feesPaidSats: 2 })
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
  })

  it.each([
    [
      'no relay was reached',
      new Nip47NetworkError('Failed to connect to wss://r', 'OTHER')
    ],
    ['the balance is too low', refusal('INSUFFICIENT_BALANCE')]
  ])('reports a payment that never left when %s', async (_, error) => {
    wallet.payInvoice.mockRejectedValue(error)

    await expect(pay()).rejects.toBe(error)
    await expect(pay()).rejects.toBe(error)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
  })

  it('finds a payment that settled without an answer', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'settled',
      preimage: invoice.preimage,
      fees_paid: 3000
    })

    await expect(pay()).resolves.toEqual({
      preimage: invoice.preimage,
      feesPaidSats: 3
    })
    expect(wallet.lookupInvoice).toHaveBeenCalledWith({
      payment_hash: invoice.paymentHash
    })
  })

  it.each([
    ['is in flight', { type: 'outgoing', state: 'pending' }],
    ['outlived its invoice', { type: 'outgoing', state: 'expired' }],
    ['comes without a preimage', { type: 'outgoing', state: 'settled' }],
    [
      'comes with a preimage of something else',
      { type: 'outgoing', state: 'settled', preimage: 'ab'.repeat(32) }
    ],
    ['holds the funds', { type: 'incoming', state: 'accepted' }],
    ['is only the invoice', { type: 'incoming', state: 'pending' }]
  ])('leaves an unanswered payment open when it %s', async (_, tx) => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue(tx)

    await expect(pay()).rejects.toMatchObject({
      ...UNCONFIRMED,
      bolt11: invoice.bolt11
    })
  })

  it.each([
    ['does not answer', timeout()],
    ['is busy', refusal('RATE_LIMITED')],
    ['cannot look payments up', refusal('NOT_IMPLEMENTED')]
  ])(
    'leaves an unanswered payment open when the wallet %s',
    async (_, error) => {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockRejectedValue(error)

      await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    }
  )

  it.each(['lnbc1invoice', 'ana@example.com'])(
    'leaves an unanswered payment open when %s has no hash to look up',
    async bolt11 => {
      wallet.payInvoice.mockRejectedValue(timeout())

      await expect(payInvoice(NWC, bolt11, 5)).rejects.toMatchObject(
        UNCONFIRMED
      )
      await expect(payInvoice(NWC, bolt11, 5)).rejects.toMatchObject(
        UNCONFIRMED
      )
      expect(wallet.payInvoice).toHaveBeenCalledExactlyOnceWith({
        invoice: bolt11,
        amount: 5000
      })
    }
  )

  it('asks the wallet that was paid from, and does not send the invoice again', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({ state: 'pending' })
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)

    await expect(pay('nostr+walletconnect://other')).rejects.toMatchObject(
      UNCONFIRMED
    )
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    expect(wallet.lookupInvoice).toHaveBeenCalledTimes(2)
    expect(getNwcClient.mock.calls.every(([nwc]) => nwc === NWC)).toBe(true)
  })

  it.each([
    ['failed', () => Promise.resolve({ type: 'outgoing', state: 'failed' })],
    ['unknown to the wallet', () => Promise.reject(refusal('NOT_FOUND'))]
  ])('sends the invoice again once the payment is %s', async (_, answer) => {
    const error = timeout()
    wallet.payInvoice.mockRejectedValueOnce(error)
    wallet.lookupInvoice.mockImplementation(answer)
    await expect(pay()).rejects.toBe(error)

    wallet.payInvoice.mockResolvedValue({ preimage: 'ab' })
    await expect(pay()).resolves.toEqual({ preimage: 'ab', feesPaidSats: 0 })
  })

  it('believes a wallet that says the payment failed, unless it is in flight', async () => {
    const error = refusal('PAYMENT_FAILED')
    wallet.payInvoice.mockRejectedValue(error)
    wallet.lookupInvoice.mockResolvedValueOnce({ state: 'pending' })
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)

    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_IMPLEMENTED'))
    await expect(pay()).rejects.toBe(error)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('stops waiting for a lookup that never ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockReturnValue(new Promise(() => undefined))
      const result = expect(pay()).rejects.toMatchObject(UNCONFIRMED)
      await vi.waitFor(() => expect(wallet.lookupInvoice).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(10_000)
      await result
    } finally {
      vi.useRealTimers()
    }
  })
})
