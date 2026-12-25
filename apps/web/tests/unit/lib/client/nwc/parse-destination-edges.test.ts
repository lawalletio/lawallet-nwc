import { describe, expect, it } from 'vitest'
import { bech32 } from 'bech32'
import {
  DestinationParseError,
  normalizeLightningInput,
  parseDestination
} from '@/lib/client/nwc/parse-destination'
import { signedInvoice } from '@/tests/helpers/bolt11'

function encodeLnurl(url: string): string {
  return bech32.encode(
    'lnurl',
    bech32.toWords(new TextEncoder().encode(url)),
    2048
  )
}

function codeOf(input: string): string {
  try {
    parseDestination(input)
  } catch (err) {
    if (err instanceof DestinationParseError) return err.code
    throw err
  }
  return 'parsed'
}

describe('parseDestination error codes', () => {
  it.each([
    ['', 'empty'],
    ['lightning:   ', 'empty'],
    ['hello world', 'unsupported'],
    ['https://example.com/%', 'unsupported'],
    ['lnbc1notaninvoice', 'invalidInvoice'],
    ['lnurl1notbech32', 'invalidLnurl']
  ])('%j is refused as %s', (input, code) => {
    expect(codeOf(input)).toBe(code)
  })

  it.each([
    'javascript:alert(1)',
    'ftp://example.com/pay',
    'file:///etc/passwd'
  ])(
    'refuses an LNURL that decodes to %s instead of an http(s) endpoint',
    target => {
      expect(codeOf(encodeLnurl(target))).toBe('invalidLnurl')
    }
  )
})

describe('parseDestination with real invoices', () => {
  it('reads amount, payment hash, memo and expiry from a signed invoice', () => {
    const before = Date.now()
    const { bolt11, paymentHash } = signedInvoice({
      sats: 2100,
      expirySeconds: 600
    })

    const parsed = parseDestination(bolt11)

    expect(parsed).toMatchObject({
      kind: 'invoice',
      bolt11,
      amountSats: 2100,
      paymentHash,
      description: 'withdraw link test'
    })
    if (parsed.kind !== 'invoice') return
    expect(parsed.expiresAt).toBeGreaterThanOrEqual(
      (Math.floor(before / 1000) + 600) * 1000
    )
    expect(parsed.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000)
  })

  it('reports no amount for a zero-amount invoice, so the user is asked for one', () => {
    const { bolt11 } = signedInvoice({ sats: null })
    expect(parseDestination(bolt11)).toMatchObject({ amountSats: null })
  })

  it('accepts a testnet invoice behind an uppercase LIGHTNING: scheme', () => {
    const { bolt11 } = signedInvoice({ sats: 10, network: 'testnet' })
    expect(parseDestination(`LIGHTNING:${bolt11}`)).toMatchObject({
      kind: 'invoice',
      amountSats: 10
    })
  })

  it('accepts an uppercase invoice, as QR codes encode them', () => {
    const { bolt11 } = signedInvoice({ sats: 10 })
    expect(parseDestination(bolt11.toUpperCase())).toMatchObject({
      kind: 'invoice',
      amountSats: 10
    })
  })
})

describe('parseDestination with Lightning addresses', () => {
  it('builds the LUD-16 URL on https for the address host', () => {
    expect(parseDestination('  Sat.Oshi_1@Pay.Example.com ')).toMatchObject({
      kind: 'lnurl-pay',
      username: 'Sat.Oshi_1',
      host: 'Pay.Example.com',
      lnurlpUrl: 'https://Pay.Example.com/.well-known/lnurlp/Sat.Oshi_1'
    })
  })

  it.each(['a@b', 'a b@example.com', 'a@example.com/path', '@example.com'])(
    'refuses %j as an address',
    input => {
      expect(codeOf(input)).toBe('unsupported')
    }
  )
})

describe('normalizeLightningInput', () => {
  it('ignores a lightning query param that is not an LNURL', () => {
    const url = 'https://shop.example/pay?lightning=lnbc1invoice'
    expect(normalizeLightningInput(url)).toBe(url)
  })
})
