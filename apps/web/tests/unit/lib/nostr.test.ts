import { describe, it, expect } from 'vitest'
import {
  generatePrivateKey,
  getPublicKeyFromPrivate,
  hexToNsec,
  nsecToHex,
  validateNsec,
  parseBunkerUrl,
  isBunkerRelayUrl
} from '@/lib/nostr'

describe('generatePrivateKey', () => {
  it('returns a 64-character hex string', () => {
    const key = generatePrivateKey()
    expect(key).toMatch(/^[0-9a-f]{64}$/)
  })

  it('generates unique keys', () => {
    const k1 = generatePrivateKey()
    const k2 = generatePrivateKey()
    expect(k1).not.toBe(k2)
  })
})

describe('getPublicKeyFromPrivate', () => {
  it('derives a 64-character hex public key', () => {
    const privKey = generatePrivateKey()
    const pubKey = getPublicKeyFromPrivate(privKey)
    expect(pubKey).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is deterministic', () => {
    const privKey = generatePrivateKey()
    expect(getPublicKeyFromPrivate(privKey)).toBe(
      getPublicKeyFromPrivate(privKey)
    )
  })

  it('different private keys produce different public keys', () => {
    const k1 = generatePrivateKey()
    const k2 = generatePrivateKey()
    expect(getPublicKeyFromPrivate(k1)).not.toBe(getPublicKeyFromPrivate(k2))
  })
})

describe('hexToNsec / nsecToHex round-trip', () => {
  it('converts hex to nsec and back', () => {
    const privKey = generatePrivateKey()
    const nsec = hexToNsec(privKey)
    expect(nsec).toMatch(/^nsec1/)
    expect(nsecToHex(nsec)).toBe(privKey)
  })
})

describe('nsecToHex', () => {
  it('throws for non-nsec bech32 input', () => {
    // npub is not nsec
    expect(() => nsecToHex('npub1abc')).toThrow()
  })

  it('throws for garbage input', () => {
    expect(() => nsecToHex('not-a-nsec')).toThrow()
  })
})

describe('validateNsec', () => {
  it('returns true for valid nsec', () => {
    const privKey = generatePrivateKey()
    const nsec = hexToNsec(privKey)
    expect(validateNsec(nsec)).toBe(true)
  })

  it('returns false for invalid string', () => {
    expect(validateNsec('not-a-nsec')).toBe(false)
  })

  it('returns false for empty string', () => {
    expect(validateNsec('')).toBe(false)
  })
})

describe('parseBunkerUrl', () => {
  it('parses a valid bunker URL with single relay', () => {
    const pubkey = 'a'.repeat(64)
    const url = `bunker://${pubkey}?relay=wss://relay.example.com`
    const result = parseBunkerUrl(url)
    expect(result.remoteUserPubkey).toBe(pubkey)
    expect(result.relays).toEqual(['wss://relay.example.com'])
    expect(result.secret).toBeUndefined()
  })

  it('parses bunker URL with multiple relays and secret', () => {
    const pubkey = 'b'.repeat(64)
    const url = `bunker://${pubkey}?relay=wss://r1.com&relay=wss://r2.com&secret=mysecret`
    const result = parseBunkerUrl(url)
    expect(result.remoteUserPubkey).toBe(pubkey)
    expect(result.relays).toEqual(['wss://r1.com', 'wss://r2.com'])
    expect(result.secret).toBe('mysecret')
  })

  it('lower-cases the signer key, the form relays match replies by', () => {
    const url = `bunker://${'AB'.repeat(32)}?relay=wss://relay.example.com`
    expect(parseBunkerUrl(url).remoteUserPubkey).toBe('ab'.repeat(32))
  })

  it('throws for missing relays', () => {
    const pubkey = 'c'.repeat(64)
    expect(() => parseBunkerUrl(`bunker://${pubkey}`)).toThrow(
      'Invalid bunker URL'
    )
  })

  it('throws for invalid URL format', () => {
    expect(() => parseBunkerUrl('not-a-url')).toThrow()
  })

  it.each([
    ['wss://relay.example.com', true],
    ['wss://relay.example.com:7777/path', true],
    ['ws://localhost:7777', true],
    ['ws://127.0.0.1:7777', true],
    ['ws://[::1]:7777', true],
    // Without TLS: the local network and Tor only.
    ['ws://127.1.2.3:7777', true],
    ['ws://192.168.1.10:7777', true],
    ['ws://10.0.0.2', true],
    ['ws://172.16.0.2', true],
    ['ws://[fd12:3456::1]:7777', true],
    ['ws://umbrel.local:4848', true],
    [`ws://${'a'.repeat(56)}.onion`, true],
    // Another host, and what the relay client turns into it.
    ['ws://relay.example.com', false],
    ['ws://8.8.8.8', false],
    ['ws://172.32.0.2', false],
    ['ws://[2606:4700::1]', false],
    // Public names that only look local.
    ['ws://127.example.com', false],
    ['ws://10.0.0.2.example.com', false],
    ['ws://localhost.example.com', false],
    ['ws://umbrel.local.example.com', false],
    ['ws://fd12.example.com', false],
    ['http://relay.example.com', false],
    ['https://relay.example.com', false],
    ['relay.example.com', false],
    ['', false]
  ])('relay %s allowed: %s', (relay, allowed) => {
    expect(isBunkerRelayUrl(relay)).toBe(allowed)
    const url = `bunker://${'d'.repeat(64)}?relay=${encodeURIComponent(relay)}`
    if (allowed) expect(parseBunkerUrl(url).relays).toEqual([relay])
    else expect(() => parseBunkerUrl(url)).toThrow('Invalid bunker URL')
  })

  it('refuses a URL with one relay it would not connect to among good ones', () => {
    const url = `bunker://${'d'.repeat(64)}?relay=wss://r1.com&relay=ws://r2.com`
    expect(() => parseBunkerUrl(url)).toThrow('Invalid bunker URL')
  })
})
