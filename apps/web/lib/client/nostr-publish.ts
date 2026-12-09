'use client'

import type { NostrEvent, NostrSigner } from '@nostrify/nostrify'
import {
  IDENTITY_CLAIMS_KIND,
  hasNip05Claim,
  withNip05Claim,
  withoutNip05Claim
} from '@/lib/nostr/identity-claims'
import {
  DEFAULT_NOSTR_RELAYS,
  parseKind0Content,
  type NostrProfile
} from '@/lib/nostr/profile'

export interface ProfileFields {
  name?: string
  displayName?: string
  picture?: string
  banner?: string
  about?: string
  nip05?: string
  lud16?: string
  website?: string
}

/**
 * Build a kind-0 event from the merged content, sign it with the supplied
 * signer, and publish to at least one of the default relays. Returns the
 * signed event so callers can seed their local cache immediately.
 *
 * Merge strategy: the caller passes only the fields they want to change;
 * we merge them over the current on-relay fields so unrelated profile keys
 * (e.g. zap settings, picture the user set elsewhere) aren't dropped.
 */
export async function publishProfile(
  signer: NostrSigner,
  currentProfile: NostrProfile | null,
  patch: ProfileFields
): Promise<NostrProfile> {
  // Preserve any kind-0 keys the app doesn't model by merging at the
  // serialized-content level when we can. If we only have a parsed
  // NostrProfile, reconstruct the Nostr content fields from it. Nostr
  // convention uses snake_case for `display_name`.
  const merged: Record<string, unknown> = {}
  if (currentProfile) {
    if (currentProfile.name !== undefined) merged.name = currentProfile.name
    if (currentProfile.displayName !== undefined)
      merged.display_name = currentProfile.displayName
    if (currentProfile.picture !== undefined)
      merged.picture = currentProfile.picture
    if (currentProfile.banner !== undefined)
      merged.banner = currentProfile.banner
    if (currentProfile.about !== undefined) merged.about = currentProfile.about
    if (currentProfile.nip05 !== undefined) merged.nip05 = currentProfile.nip05
    if (currentProfile.lud16 !== undefined) merged.lud16 = currentProfile.lud16
    if (currentProfile.website !== undefined)
      merged.website = currentProfile.website
  }
  if (patch.name !== undefined) merged.name = patch.name
  if (patch.displayName !== undefined) merged.display_name = patch.displayName
  if (patch.picture !== undefined) merged.picture = patch.picture
  if (patch.banner !== undefined) merged.banner = patch.banner
  if (patch.about !== undefined) merged.about = patch.about
  if (patch.nip05 !== undefined) merged.nip05 = patch.nip05
  if (patch.lud16 !== undefined) merged.lud16 = patch.lud16
  if (patch.website !== undefined) merged.website = patch.website

  const content = JSON.stringify(merged)
  const template = {
    kind: 0,
    content,
    tags: [],
    created_at: Math.floor(Date.now() / 1000)
  }

  const signed = await signer.signEvent(template)

  await publishToRelays(signed, 'profile')

  const parsed = parseKind0Content(signed.pubkey, signed.content)
  if (!parsed) {
    throw new Error(
      'Published profile but failed to parse the signed content back'
    )
  }
  return parsed
}

/**
 * Publish a signed event to every default relay in parallel; at least one
 * must accept. When every relay fails, name each one's reason instead of the
 * bare "All promises were rejected".
 */
async function publishToRelays(
  signed: NostrEvent,
  what: string
): Promise<void> {
  const { SimplePool } = await import('nostr-tools/pool')
  const pool = new SimplePool()
  try {
    await Promise.any(
      pool.publish(DEFAULT_NOSTR_RELAYS, signed as never)
    ).catch((err: unknown) => {
      const reasons = err instanceof AggregateError ? err.errors : [err]
      const detail = DEFAULT_NOSTR_RELAYS.map(
        (url, i) =>
          `${url.replace(/^wss:\/\//, '')}: ${
            (reasons[i] as Error | undefined)?.message ?? reasons[i]
          }`
      ).join('; ')
      throw new Error(`No Nostr relay accepted the ${what} (${detail})`)
    })
  } finally {
    try {
      pool.close(DEFAULT_NOSTR_RELAYS)
    } catch {
      // best-effort cleanup — a closed pool can throw on already-closed sockets
    }
  }
}

/**
 * The newest kind-10011 identity-claims event for `pubkey`, or null when the
 * relays that answered have none. Throws when no relay answered at all: the
 * event is replaceable, so "unknown" must never be mistaken for "empty" or a
 * publish would wipe the user's other claims.
 */
export async function fetchIdentityClaims(
  pubkey: string
): Promise<NostrEvent | null> {
  const { SimplePool } = await import('nostr-tools/pool')
  const pool = new SimplePool()
  try {
    const events: NostrEvent[] = []
    const reasons = await new Promise<{ url: string; reason: string }[]>(
      resolve => {
        pool.subscribeEose(
          DEFAULT_NOSTR_RELAYS,
          { kinds: [IDENTITY_CLAIMS_KIND], authors: [pubkey], limit: 1 },
          {
            maxWait: 6_000,
            onevent: event => void events.push(event as NostrEvent),
            onclose: resolve
          }
        )
      }
    )
    // nostr-tools closes a relay's subscription with this exact reason once
    // it sent EOSE; anything else (timeout, connection failure) is a miss.
    const answered = reasons.some(
      r => r.reason === 'closed automatically on eose'
    )
    if (!answered && events.length === 0) {
      throw new Error('No Nostr relay answered')
    }
    return events.reduce<NostrEvent | null>(
      (newest, e) => (!newest || e.created_at > newest.created_at ? e : newest),
      null
    )
  } finally {
    try {
      pool.close(DEFAULT_NOSTR_RELAYS)
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Add (`claimed`) or remove the NIP-39 `nip05` claim for `address` on the
 * signer's kind-10011 event. Every other claim on the event is kept: it is
 * replaceable, so the latest one is re-read right before signing. Returns
 * null without signing when the event already says what was asked.
 */
export async function setNip05Claim(
  signer: NostrSigner,
  address: string,
  claimed: boolean,
  { onSigned }: { onSigned?: () => void } = {}
): Promise<NostrEvent | null> {
  const pubkey = await signer.getPublicKey()
  const current = await fetchIdentityClaims(pubkey)
  const tags = current?.tags ?? []
  if (hasNip05Claim(tags, address) === claimed) return null
  const signed = await signer.signEvent({
    kind: IDENTITY_CLAIMS_KIND,
    content: current?.content ?? '',
    tags: claimed
      ? withNip05Claim(tags, address)
      : withoutNip05Claim(tags, address),
    created_at: Math.max(
      Math.floor(Date.now() / 1000),
      (current?.created_at ?? 0) + 1
    )
  })
  onSigned?.()
  await publishToRelays(signed, 'identity claim')
  return signed
}
