import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Nip47ReplyTimeoutError, Nip47WalletError } from '@getalby/sdk'

const { walletMakeInvoice, walletLookup, getNwcClient } = vi.hoisted(() => ({
  walletMakeInvoice: vi.fn(),
  walletLookup: vi.fn(),
  getNwcClient: vi.fn()
}))

vi.mock('@/lib/client/nwc/nwc-client', () => ({ getNwcClient }))

import { lookupInvoice, makeInvoice } from '@/lib/client/nwc/receive'

const NWC = 'nostr+walletconnect://abc?secret=def'

beforeEach(() => {
  walletMakeInvoice.mockReset()
  walletLookup.mockReset()
  getNwcClient.mockReset()
  getNwcClient.mockResolvedValue({
    makeInvoice: walletMakeInvoice,
    lookupInvoice: walletLookup
  })
})

describe('makeInvoice', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses amount %s without contacting the wallet',
    async amount => {
      await expect(makeInvoice(NWC, amount)).rejects.toThrow('Enter an amount')
      expect(getNwcClient).not.toHaveBeenCalled()
    }
  )

  it('asks the wallet for the amount in millisats and returns the invoice in sats and epoch ms', async () => {
    walletMakeInvoice.mockResolvedValue({
      invoice: 'lnbc210n1minted',
      payment_hash: 'ab'.repeat(32),
      amount: 21_999,
      description: 'coffee',
      expires_at: 1_700_000_000
    })

    const invoice = await makeInvoice(NWC, 21, 'coffee')

    expect(walletMakeInvoice).toHaveBeenCalledExactlyOnceWith({
      amount: 21_000,
      description: 'coffee'
    })
    expect(invoice).toEqual({
      bolt11: 'lnbc210n1minted',
      paymentHash: 'ab'.repeat(32),
      amountSats: 21,
      description: 'coffee',
      expiresAt: 1_700_000_000_000
    })
  })

  it('keeps the requested memo and no expiry when the wallet returns neither', async () => {
    walletMakeInvoice.mockResolvedValue({
      invoice: 'lnbc1minted',
      payment_hash: 'cd'.repeat(32),
      amount: 5000
    })

    const invoice = await makeInvoice(NWC, 5, 'tip')

    expect(invoice.description).toBe('tip')
    expect(invoice.expiresAt).toBeNull()
  })

  it('surfaces the refusal of a wallet that cannot receive', async () => {
    walletMakeInvoice.mockRejectedValue(
      new Nip47WalletError('make_invoice is not supported', 'NOT_IMPLEMENTED')
    )

    await expect(makeInvoice(NWC, 5)).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED'
    })
  })
})

describe('lookupInvoice', () => {
  it('throws on a transport failure instead of reporting the invoice unpaid', async () => {
    walletLookup.mockRejectedValue(
      new Nip47ReplyTimeoutError('reply timeout: event 1', 'INTERNAL')
    )

    await expect(lookupInvoice(NWC, 'aa'.repeat(32))).rejects.toBeInstanceOf(
      Nip47ReplyTimeoutError
    )
  })
})
