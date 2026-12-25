import { describe, expect, it } from 'vitest'
import {
  formatCardId,
  isValidCardId,
  stripCardId
} from '@/lib/client/nfc-card-id'

describe('stripCardId', () => {
  it('removes colons and whitespace and upper-cases the hex', () => {
    expect(stripCardId(' 04:ab:cd\tef:12 34:56\n')).toBe('04ABCDEF123456')
  })
})

describe('isValidCardId', () => {
  it.each([
    ['04:AB:CD:EF:12:34:56', '7-byte UID with colons'],
    ['04abcdef123456', '7-byte UID collapsed, lower case'],
    ['DE:AD:BE:EF', '4-byte UID'],
    ['deadbeef', '4-byte UID collapsed']
  ])('accepts %s (%s)', input => {
    expect(isValidCardId(input)).toBe(true)
  })

  it.each([
    ['', 'empty'],
    ['04:AB:CD:EF:12:34:5', 'odd number of hex digits'],
    ['04ABCDEF1234', '6 bytes'],
    ['04ABCDEF12345678', '8 bytes'],
    ['04ABCDEF12345G', 'non-hex character'],
    ['04-AB-CD-EF-12-34-56', 'dash separators'],
    ['0x04ABCDEF1234', 'a 0x prefix']
  ])('refuses %j (%s)', input => {
    expect(isValidCardId(input)).toBe(false)
  })
})

describe('formatCardId', () => {
  it('returns the canonical upper-case colon form whatever was pasted', () => {
    expect(formatCardId('04abcdef123456')).toBe('04:AB:CD:EF:12:34:56')
    expect(formatCardId('de:ad be:ef')).toBe('DE:AD:BE:EF')
    expect(formatCardId('04:AB:CD:EF:12:34:56')).toBe('04:AB:CD:EF:12:34:56')
  })

  it('returns null instead of storing an invalid UID', () => {
    expect(formatCardId('04ABCDEF1234')).toBeNull()
    expect(formatCardId('not a card')).toBeNull()
  })
})
