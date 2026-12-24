import { describe, expect, it } from 'vitest'
import { firstBoltcardUrl, ndefRecordToUrl } from '@/lib/client/ndef-url'

const CARD = 'lnurlw://card.example/api/cards/1/scan?p=AA&c=BB'
const bytes = (text: string) => new TextEncoder().encode(text)

describe('ndefRecordToUrl', () => {
  it.each([
    ['no data', undefined],
    ['null data', null],
    ['empty data', new Uint8Array(0)],
    ['data that is not a buffer', 'lnurlw://x' as unknown as BufferSource]
  ])('reads nothing from a record with %s', (_label, data) => {
    expect(ndefRecordToUrl({ recordType: 'url', data })).toBeNull()
  })

  it('reads only the record slice of a shared buffer', () => {
    const padded = bytes(`XXXX${CARD}YYYY`)
    const view = new DataView(padded.buffer, 4, CARD.length)

    expect(ndefRecordToUrl({ recordType: 'url', data: view })).toBe(CARD)
  })

  it('reads an ArrayBuffer payload', () => {
    const data = bytes(CARD).buffer as ArrayBuffer
    expect(ndefRecordToUrl({ recordType: 'absolute-url', data })).toBe(CARD)
  })

  it('falls back to UTF-8 when the record names an encoding the browser does not know', () => {
    expect(
      ndefRecordToUrl({
        recordType: 'text',
        encoding: 'klingon-8',
        data: bytes(CARD)
      })
    ).toBe(CARD)
  })

  it('strips NUL padding around the link', () => {
    expect(
      ndefRecordToUrl({ recordType: 'url', data: bytes(`${CARD}\u0000\u0000`) })
    ).toBe(CARD)
  })

  it.each([
    [
      'a prefix code outside the NFC Forum table',
      [0x7f, ...bytes('card.example/x')]
    ],
    ['a prefix byte with nothing after it', [0x04]],
    [
      'control characters in the body',
      [0x04, ...bytes('card.example/\u0007x')]
    ],
    [
      'a prefix that is not a payment scheme',
      [0x05, ...bytes('+5491100000000')]
    ]
  ])('refuses a raw URI payload with %s', (_label, payload) => {
    expect(
      ndefRecordToUrl({ recordType: 'url', data: Uint8Array.from(payload) })
    ).toBeNull()
  })

  it.each([
    ['too short to hold a language code', [0x02, 0x65]],
    ['a zero-length language code', [0x00, ...bytes('hello there')]],
    ['a language code longer than the payload', [0x3f, ...bytes('en')]],
    ['a language code that is not letters', [0x02, 0x31, 0x32, ...bytes(CARD)]],
    ['text that is not a payment link', [0x02, ...bytes('enhello there')]]
  ])('refuses a raw text payload with %s', (_label, payload) => {
    expect(
      ndefRecordToUrl({ recordType: 'text', data: Uint8Array.from(payload) })
    ).toBeNull()
  })

  it('finds the link in a record of an unknown type, plain or URI-prefixed', () => {
    const tail = 'card.example/api/cards/1/scan?p=AA&c=BB'
    expect(ndefRecordToUrl({ recordType: 'unknown', data: bytes(CARD) })).toBe(
      CARD
    )
    expect(
      ndefRecordToUrl({
        recordType: 'mime',
        data: Uint8Array.from([0x04, ...bytes(tail)])
      })
    ).toBe(`https://${tail}`)
    expect(
      ndefRecordToUrl({ recordType: 'mime', data: bytes('{"hello":1}') })
    ).toBeNull()
  })

  it('reads a text-framed link in a record of an unknown type when the status byte is not a web prefix code', () => {
    expect(
      ndefRecordToUrl({
        recordType: 'unknown',
        data: Uint8Array.from([0x05, ...bytes(`en-US${CARD}`)])
      })
    ).toBe(CARD)
  })

  // BUG: for record types other than url/text, the URI-prefix guess runs
  // before the text-frame guess. A text frame with a 2-letter language has
  // status byte 0x02, which is also the URI code for "https://www.", so the
  // reader hands back "https://www.enlnurlw://…" instead of the card link.
  // Correct: the card link.
  it.fails(
    'reads a text-framed link with a 2-letter language in a record of an unknown type',
    () => {
      expect(
        ndefRecordToUrl({
          recordType: 'unknown',
          data: Uint8Array.from([0x02, ...bytes(`en${CARD}`)])
        })
      ).toBe(CARD)
    }
  )
})

describe('firstBoltcardUrl', () => {
  it('returns nothing for a missing record list', () => {
    expect(firstBoltcardUrl(null)).toBeNull()
    expect(firstBoltcardUrl(undefined)).toBeNull()
  })

  it('falls back to the first https link when the tag carries no LNURL', () => {
    expect(
      firstBoltcardUrl([
        { recordType: 'text', data: bytes('hello') },
        { recordType: 'url', data: bytes('https://one.example/a') },
        { recordType: 'url', data: bytes('https://two.example/b') }
      ])
    ).toBe('https://one.example/a')
  })

  it('prefers a bech32 LNURL record over an earlier https link', () => {
    expect(
      firstBoltcardUrl([
        { recordType: 'url', data: bytes('https://play.google.com/store') },
        { recordType: 'text', data: bytes('LNURL1DP68GURN8GHJ7') }
      ])
    ).toBe('LNURL1DP68GURN8GHJ7')
  })
})
