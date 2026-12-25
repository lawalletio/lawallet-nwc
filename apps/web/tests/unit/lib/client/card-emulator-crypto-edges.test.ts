import { describe, expect, it } from 'vitest'
import {
  buildScanUrl,
  inspectPayLink,
  inspectPayRequest
} from '@/lib/client/card-emulator-crypto'

const CARD = 'card-1'
const LINK = `lnurlp://pay.example.com/api/cards/${CARD}/lnurlp`

describe('buildScanUrl', () => {
  it('does not double the slash of a base URL that ends with several', () => {
    expect(
      buildScanUrl('https://host.example//', CARD, { p: 'AA', c: 'BB' })
    ).toBe(`https://host.example/api/cards/${CARD}/scan?p=AA&c=BB`)
  })
})

describe('inspectPayLink', () => {
  it.each([
    ['null', null],
    ['a string', 'lnurlp://x'],
    ['a number', 7]
  ])('refuses a scan body that is %s', (_label, body) => {
    expect(inspectPayLink(body, CARD)).toEqual({
      ok: false,
      reason: 'Scan response is not an object'
    })
  })

  it.each([
    ['a number', 42],
    ['an empty string', ''],
    ['null', null]
  ])('refuses a payLink that is %s', (_label, payLink) => {
    expect(inspectPayLink({ payLink }, CARD)).toEqual({
      ok: false,
      reason: 'payLink is not a string'
    })
  })

  it.each([
    [
      'an https URL',
      `https://pay.example.com/api/cards/${CARD}/lnurlp`,
      /must start with lnurlp:\/\//
    ],
    [
      'an upper-case scheme',
      LINK.replace('lnurlp', 'LNURLP'),
      /must start with lnurlp:\/\//
    ],
    [
      'a Lightning Address endpoint',
      'lnurlp://pay.example.com/api/LUD16/satoshi',
      /Lightning Address/
    ],
    ['an unparseable host', 'lnurlp://exa mple.com:port/x', /not a valid URL/],
    [
      'another card',
      'lnurlp://pay.example.com/api/cards/card-2/lnurlp',
      /expected \/api\/cards\/card-1\/lnurlp/
    ],
    ['a longer path on this card', `${LINK}/cb`, /expected/]
  ])('refuses %s and echoes the link back', (_label, payLink, reason) => {
    const check = inspectPayLink({ payLink }, CARD)

    expect(check.ok).toBe(false)
    expect(check.payLink).toBe(payLink)
    expect(check.reason).toMatch(reason)
  })

  it('accepts this card link with a query string', () => {
    expect(inspectPayLink({ payLink: `${LINK}?p=AA&c=BB` }, CARD).ok).toBe(true)
  })
})

describe('inspectPayRequest', () => {
  it.each([
    ['null', null],
    ['a string', 'payRequest']
  ])('refuses a body that is %s', (_label, body) => {
    expect(inspectPayRequest(body, CARD)).toEqual({
      ok: false,
      reason: 'payLink response is not an object'
    })
  })

  it('reports an ERROR without a text reason generically', () => {
    expect(inspectPayRequest({ status: 'ERROR', reason: 5 }, CARD)).toEqual({
      ok: false,
      reason: 'payLink returned ERROR'
    })
  })

  it.each([
    [
      'a withdrawRequest',
      { tag: 'withdrawRequest' },
      'payLink did not return a payRequest'
    ],
    [
      'a payRequest without a callback',
      { tag: 'payRequest' },
      'payRequest is missing a callback'
    ],
    [
      'a callback for another card',
      {
        tag: 'payRequest',
        callback: 'https://pay.example.com/api/cards/card-2/lnurlp/cb'
      },
      `callback does not target /api/cards/${CARD}/lnurlp/cb`
    ]
  ])('refuses %s', (_label, body, reason) => {
    expect(inspectPayRequest(body, CARD)).toEqual({ ok: false, reason })
  })
})
