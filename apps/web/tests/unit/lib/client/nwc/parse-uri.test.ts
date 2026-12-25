import { describe, expect, it } from 'vitest'
import { parseNwc, truncatePubkey } from '@/lib/client/nwc/parse-uri'

const PUBKEY = 'a1'.repeat(32)
const SECRET = 'f0'.repeat(32)

describe('parseNwc', () => {
  it('reads the wallet pubkey, every relay and the name', () => {
    const parsed = parseNwc(
      `nostr+walletconnect://${PUBKEY}?relay=wss://one.example&relay=wss://two.example&secret=${SECRET}&name=Alby%20Hub&lud16=me@example.com`
    )

    expect(parsed).toEqual({
      pubkey: PUBKEY,
      relays: ['wss://one.example', 'wss://two.example'],
      name: 'Alby Hub'
    })
  })

  it('never exposes the connection secret', () => {
    const parsed = parseNwc(
      `nostr+walletconnect://${PUBKEY}?relay=wss://one.example&secret=${SECRET}`
    )

    expect(JSON.stringify(parsed)).not.toContain(SECRET)
  })

  it('falls back to the lightning address as the name, then to none', () => {
    expect(
      parseNwc(`nostr+walletconnect://${PUBKEY}?lud16=me@example.com`)?.name
    ).toBe('me@example.com')
    expect(parseNwc(`nostr+walletconnect://${PUBKEY}`)).toEqual({
      pubkey: PUBKEY,
      relays: [],
      name: null
    })
  })

  it('returns null for text that is not a connection string', () => {
    expect(parseNwc('')).toBeNull()
    expect(parseNwc('just some words')).toBeNull()
  })
})

describe('truncatePubkey', () => {
  it('shortens a full pubkey to its first and last 8 characters', () => {
    expect(truncatePubkey(`12345678${'0'.repeat(48)}abcdefgh`)).toBe(
      '12345678…abcdefgh'
    )
  })

  it('leaves a value of 16 characters or fewer untouched', () => {
    expect(truncatePubkey('1234567890abcdef')).toBe('1234567890abcdef')
    expect(truncatePubkey('')).toBe('')
  })
})
