import { describe, expect, it } from 'vitest'
import {
  hasNip05Claim,
  nip05ClaimTag,
  withNip05Claim
} from '@/lib/nostr/identity-claims'

describe('nip05ClaimTag', () => {
  it('puts the domain in the indexed value and the name in the proof', () => {
    expect(nip05ClaimTag('Bob@Example.com')).toEqual([
      'i',
      'nip05:example.com',
      'bob'
    ])
  })

  it('rejects malformed identifiers', () => {
    expect(nip05ClaimTag('example.com')).toBeNull()
    expect(nip05ClaimTag('@example.com')).toBeNull()
    expect(nip05ClaimTag('bob@')).toBeNull()
    expect(nip05ClaimTag('  @example.com')).toBeNull()
    expect(nip05ClaimTag('bob@  ')).toBeNull()
  })
})

describe('withNip05Claim', () => {
  const github = ['i', 'github:bob', 'gist-id']

  it('keeps every other claim of the replaceable event', () => {
    expect(withNip05Claim([github], 'bob@example.com')).toEqual([
      github,
      ['i', 'nip05:example.com', 'bob']
    ])
  })

  it('does not duplicate an existing claim', () => {
    const tags = withNip05Claim(
      [['i', 'nip05:Example.com', 'Bob'], github],
      'bob@example.com'
    )
    expect(tags).toEqual([github, ['i', 'nip05:example.com', 'bob']])
    expect(hasNip05Claim(tags, 'BOB@example.com')).toBe(true)
  })

  it('refuses to build a claim from a malformed address', () => {
    expect(() => withNip05Claim([github], 'example.com')).toThrow(
      'Not a NIP-05 identifier'
    )
    expect(hasNip05Claim([github], 'example.com')).toBe(false)
  })

  it('ignores short tags while matching', () => {
    expect(hasNip05Claim([['i'], ['p', 'x']], 'bob@example.com')).toBe(false)
  })

  it('treats another name on the same domain as a different claim', () => {
    const tags = [['i', 'nip05:example.com', 'alice']]
    expect(hasNip05Claim(tags, 'bob@example.com')).toBe(false)
    expect(withNip05Claim(tags, 'bob@example.com')).toHaveLength(2)
  })
})
