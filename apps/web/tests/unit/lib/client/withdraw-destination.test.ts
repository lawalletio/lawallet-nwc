import { describe, expect, it } from 'vitest'
import { parseDestination } from '@/lib/client/withdraw-destination'

// A real, signed 2500-sat mainnet invoice (BOLT-11 spec test vector).
const INVOICE =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'

describe('parseDestination', () => {
  it('ignores empty input', () => {
    expect(parseDestination('   ')).toBeNull()
  })

  it('reads invoices (any case, lightning: prefix) with their amount', () => {
    expect(parseDestination(INVOICE)).toEqual({
      kind: 'invoice',
      value: INVOICE,
      amountSats: 250000
    })
    expect(parseDestination(`lightning:${INVOICE.toUpperCase()}`)).toEqual({
      kind: 'invoice',
      value: INVOICE,
      amountSats: 250000
    })
  })

  it('flags a corrupt invoice', () => {
    expect(parseDestination('lnbc1notaninvoice')).toEqual({
      kind: 'invalidInvoice'
    })
  })

  it('reads lightning addresses and lowercases them', () => {
    expect(parseDestination(' Alice@Example.com ')).toEqual({
      kind: 'address',
      value: 'alice@example.com'
    })
    expect(parseDestination('lightning:bob@pay.example.org')).toEqual({
      kind: 'address',
      value: 'bob@pay.example.org'
    })
  })

  it('flags payloads that pay out instead of receiving', () => {
    expect(parseDestination('lnurlw://card.example.com/ln?p=1&c=2')).toEqual({
      kind: 'paying'
    })
    expect(
      parseDestination(
        `https://x.example.com/w/${'a'.repeat(43)}?lightning=LNURL1ABC`
      )
    ).toEqual({ kind: 'paying' })
  })

  it('rejects anything else', () => {
    expect(parseDestination('hello')).toEqual({ kind: 'unsupported' })
    expect(parseDestination('npub1abc')).toEqual({ kind: 'unsupported' })
  })
})
