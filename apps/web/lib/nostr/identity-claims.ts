/**
 * NIP-39 external identity claims (kind 10011), extended with the `nip05`
 * claim type proposed in nostr-protocol/nips#2577:
 *
 *   ["i", "nip05:<domain>", "<local-part>"]
 *
 * The domain is the identity (the indexed tag value), so relays can answer
 * "who claims this domain" with `{"kinds":[10011],"#i":["nip05:<domain>"]}`.
 * The proof is the local-part; verification is the plain NIP-05 lookup.
 */
export const IDENTITY_CLAIMS_KIND = 10011

/** `["i", "nip05:<domain>", "<local-part>"]`, or null for a malformed address. */
export function nip05ClaimTag(address: string): string[] | null {
  const at = address.lastIndexOf('@')
  if (at <= 0 || at === address.length - 1) return null
  const local = address.slice(0, at).trim().toLowerCase()
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
  if (!local || !domain) return null
  return ['i', `nip05:${domain}`, local]
}

function sameClaim(tag: string[], claim: string[]): boolean {
  return (
    tag[0] === 'i' &&
    tag[1]?.toLowerCase() === claim[1] &&
    tag[2]?.toLowerCase() === claim[2]
  )
}

export function hasNip05Claim(tags: string[][], address: string): boolean {
  const claim = nip05ClaimTag(address)
  return Boolean(claim && tags.some(tag => sameClaim(tag, claim)))
}

/**
 * The tag list with this address claimed. Kind 10011 is replaceable, so every
 * other claim (github, twitter, other domains…) must be carried over or it is
 * wiped from the user's profile.
 */
export function withNip05Claim(tags: string[][], address: string): string[][] {
  const claim = nip05ClaimTag(address)
  if (!claim) throw new Error(`Not a NIP-05 identifier: ${address}`)
  return [...tags.filter(tag => !sameClaim(tag, claim)), claim]
}

/** The tag list without this address's claim; every other claim is kept. */
export function withoutNip05Claim(
  tags: string[][],
  address: string
): string[][] {
  const claim = nip05ClaimTag(address)
  return claim ? tags.filter(tag => !sameClaim(tag, claim)) : tags
}
