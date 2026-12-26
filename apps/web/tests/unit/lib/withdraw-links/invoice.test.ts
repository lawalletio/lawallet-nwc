import { bech32 } from 'bech32'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ClaimRejection,
  MAX_FINAL_CLTV_BLOCKS,
  validateClaimInvoice
} from '@/lib/withdraw-links/invoice'
import { parseExactPaymentInvoice } from '@/lib/invoice-utils'
import { signedInvoice } from '@/tests/helpers/bolt11'

function rejection(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    if (err instanceof ClaimRejection) return err.reason
    throw err
  }
  return undefined
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('validateClaimInvoice', () => {
  it('accepts an exact-amount invoice, normalising prefix and case', () => {
    const inv = signedInvoice({ sats: 1000 })
    expect(
      validateClaimInvoice(`lightning:${inv.bolt11.toUpperCase()}`, 1000)
    ).toEqual({ bolt11: inv.bolt11, paymentHash: inv.paymentHash })
  })

  it('rejects any amount but the exact one, to the msat', () => {
    expect(
      rejection(() =>
        validateClaimInvoice(signedInvoice({ msats: '999999' }).bolt11, 1000)
      )
    ).toBe('WRONG_AMOUNT')
    expect(
      rejection(() =>
        validateClaimInvoice(signedInvoice({ msats: '1000001' }).bolt11, 1000)
      )
    ).toBe('WRONG_AMOUNT')
  })

  it('rejects amountless and tampered invoices', () => {
    expect(
      rejection(() =>
        validateClaimInvoice(signedInvoice({ sats: null }).bolt11, 1000)
      )
    ).toBe('INVALID_INVOICE')
    const { bolt11 } = signedInvoice()
    const i = bolt11.length - 8
    const tampered =
      bolt11.slice(0, i) + (bolt11[i] === 'q' ? 'p' : 'q') + bolt11.slice(i + 1)
    expect(rejection(() => validateClaimInvoice(tampered, 1000))).toBe(
      'INVALID_INVOICE'
    )
  })

  it('takes the longest default expiry in use and refuses one beyond it', () => {
    const days = (n: number) => signedInvoice({ expirySeconds: n * 86_400 })
    const week = days(7)
    expect(validateClaimInvoice(week.bolt11, 1000).paymentHash).toBe(
      week.paymentHash
    )
    const long = days(9)
    expect(rejection(() => validateClaimInvoice(long.bolt11, 1000))).toBe(
      'INVALID_INVOICE'
    )
    // Already claimed with it: a repeat is answered, not judged again.
    expect(
      validateClaimInvoice(long.bolt11, 1000, { repeatOf: long.paymentHash })
        .paymentHash
    ).toBe(long.paymentHash)
  })

  it('takes the final timeout every known wallet asks for, and refuses one above the cap', () => {
    const blocks = (n: number | number[] | null) =>
      signedInvoice({ finalCltvBlocks: n })
    // None given, one below BOLT-11's own, Core Lightning, LND, Phoenix, Electrum, and the cap itself.
    for (const n of [null, 9, 18, 80, 144, 147, MAX_FINAL_CLTV_BLOCKS]) {
      const inv = blocks(n)
      expect(validateClaimInvoice(inv.bolt11, 1000).paymentHash).toBe(
        inv.paymentHash
      )
    }
    const over = blocks(MAX_FINAL_CLTV_BLOCKS + 1)
    expect(rejection(() => validateClaimInvoice(over.bolt11, 1000))).toBe(
      'INVALID_INVOICE'
    )
    expect(
      validateClaimInvoice(over.bolt11, 1000, { repeatOf: over.paymentHash })
        .paymentHash
    ).toBe(over.paymentHash)
    // Wallets disagree on which of several counts, so none may be above it.
    for (const several of [
      [MAX_FINAL_CLTV_BLOCKS + 1, 18],
      [18, MAX_FINAL_CLTV_BLOCKS + 1]
    ]) {
      expect(
        rejection(() => validateClaimInvoice(blocks(several).bolt11, 1000))
      ).toBe('INVALID_INVOICE')
    }
  })

  it('refuses a final timeout too long to read as a number', () => {
    const inv = signedInvoice({ finalCltvBlocks: 18 })
    const { prefix, words } = bech32.decode(inv.bolt11, 5000)
    // One more field 24, with 210 words, ahead of the 104 of the signature.
    // It names no payee, so the signature still gives some public key.
    const field = [24, 210 >> 5, 210 % 32, ...Array(210).fill(0)]
    const bolt11 = bech32.encode(
      prefix,
      [...words.slice(0, -104), ...field, ...words.slice(-104)],
      5000
    )
    // What makes this case different: above the cap is not what it is.
    expect(parseExactPaymentInvoice(bolt11).minFinalCltvBlocks).toBeNaN()

    expect(rejection(() => validateClaimInvoice(bolt11, 1000))).toBe(
      'INVALID_INVOICE'
    )
    expect(
      validateClaimInvoice(bolt11, 1000, { repeatOf: inv.paymentHash })
        .paymentHash
    ).toBe(inv.paymentHash)
  })

  it('rejects expired invoices and ones with under 30s left', () => {
    expect(
      rejection(() =>
        validateClaimInvoice(
          signedInvoice({ expirySeconds: 60, ageSeconds: 120 }).bolt11,
          1000
        )
      )
    ).toBe('INVOICE_EXPIRED')
    expect(
      rejection(() =>
        validateClaimInvoice(
          signedInvoice({ expirySeconds: 60, ageSeconds: 40 }).bolt11,
          1000
        )
      )
    ).toBe('INVOICE_EXPIRED')
  })

  it('skips the lifetime check for a repeat of the claim already on the row', () => {
    const spent = signedInvoice({ expirySeconds: 60, ageSeconds: 120 })
    // A retry is answered from the row and never paid, so an invoice that
    // ran out since the first attempt must not be turned away here.
    expect(
      validateClaimInvoice(spent.bolt11, 1000, { repeatOf: spent.paymentHash })
    ).toEqual({ bolt11: spent.bolt11, paymentHash: spent.paymentHash })
    // Any other hash still gets the full check.
    expect(
      rejection(() =>
        validateClaimInvoice(spent.bolt11, 1000, { repeatOf: 'f'.repeat(64) })
      )
    ).toBe('INVOICE_EXPIRED')
    // And the exemption covers nothing else.
    expect(
      rejection(() =>
        validateClaimInvoice(spent.bolt11, 999, { repeatOf: spent.paymentHash })
      )
    ).toBe('WRONG_AMOUNT')
  })

  it('allows test networks in development only', () => {
    const testnet = signedInvoice({ network: 'testnet' }).bolt11
    const regtest = signedInvoice({ network: 'regtest' }).bolt11
    expect(testnet.startsWith('lntb')).toBe(true)
    expect(regtest.startsWith('lnbcrt')).toBe(true)
    expect(validateClaimInvoice(regtest, 1000).bolt11).toBe(regtest)
    // Signet (`lntbs`) is not testnet (`lntb`): no network here settles it.
    expect(
      rejection(() =>
        validateClaimInvoice(signedInvoice({ network: 'signet' }).bolt11, 1000)
      )
    ).toBe('WRONG_NETWORK')

    vi.stubEnv('NODE_ENV', 'production')
    expect(rejection(() => validateClaimInvoice(testnet, 1000))).toBe(
      'WRONG_NETWORK'
    )
    expect(rejection(() => validateClaimInvoice(regtest, 1000))).toBe(
      'WRONG_NETWORK'
    )
    expect(rejection(() => validateClaimInvoice('garbage', 1000))).toBe(
      'WRONG_NETWORK'
    )
  })
})
