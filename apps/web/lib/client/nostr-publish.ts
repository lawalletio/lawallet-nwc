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
  parseKind0Metadata,
  ProfileSignerMismatchError,
  ProfileUnreadableError,
  type NostrProfile
} from '@/lib/nostr/profile'
import type { RetryProfileLookup } from '@/lib/client/nostr-profile'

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

const KIND0_KEYS: Record<keyof ProfileFields, string> = {
  name: 'name',
  displayName: 'display_name',
  picture: 'picture',
  banner: 'banner',
  about: 'about',
  nip05: 'nip05',
  lud16: 'lud16',
  website: 'website'
}

/** What the user was looking at when they edited the profile. */
export interface ProfileForm {
  /** The key the profile belongs to. */
  pubkey: string | null
  /** The profile the form was filled from, or null when it had none. */
  filledWith: NostrProfile | null
  /** The copy known by now, when a newer one arrived after filling the form. */
  latest?: NostrProfile | null
  /**
   * Present when the profile could not be looked up, so having none proves
   * nothing yet: looks it up again.
   */
  retryLookup?: RetryProfileLookup
}

/**
 * Apply `patch` to the kind-0 event of `form.pubkey` and publish it to at least
 * one of the default relays. Returns the published profile so callers can seed
 * their local cache immediately.
 *
 * Kind-0 is replaceable: whatever we leave out is gone. So the newest event is
 * re-read right before signing and only what the user changed is written over
 * it: a field that still says what the form was filled with was not edited,
 * and a blank field of a form that was never filled does not clear the
 * published one.
 *
 * Throws without signing: `ProfileSignerMismatchError` when the signer holds
 * another key, `ProfileUnreadableError` when the relays cannot tell which is
 * the current profile.
 */
export async function publishProfile(
  signer: NostrSigner,
  { pubkey, filledWith, latest, retryLookup }: ProfileForm,
  patch: ProfileFields
): Promise<NostrProfile> {
  const signerPubkey = await signer.getPublicKey()
  if (signerPubkey !== pubkey) throw new ProfileSignerMismatchError()

  const retried = await retryLookup?.()
  const shown = retried?.profile ?? latest ?? filledWith
  const { newest, missed } = await readNewest(signerPubkey, 0)
  // Most relays are enough when there is something to check their answer with:
  // the date of the profile shown, or a lookup that found none either.
  // Otherwise a silent relay may be the one that knows better.
  const checked = shown ? newest && shown.createdAt : !retried?.unread
  // The relays only have copies older than the one shown. If they all answered,
  // no relay kept it: its fields are written again over their newest copy.
  const lost = newest && newest.created_at < (shown?.createdAt ?? 0)
  if (missed > (checked && !lost ? DEFAULT_NOSTR_RELAYS.length / 2 : 0)) {
    throw new ProfileUnreadableError()
  }

  const published = newest && parseKind0Metadata(newest.content)
  const merged: Record<string, unknown> = { ...published }
  for (const [field, key] of Object.entries(KIND0_KEYS) as [
    keyof ProfileFields,
    string
  ][]) {
    const known = shown?.[field]
    // A field missing from the lost copy was not in the profile any more.
    if (lost) delete merged[key]
    if ((lost || !published) && known !== undefined) merged[key] = known
    const value = patch[field]
    const filled = filledWith?.[field] ?? ''
    if (value !== undefined && value.trim() !== filled.trim()) {
      merged[key] = value
    }
  }

  const content = JSON.stringify(merged)
  const template = {
    kind: 0,
    content,
    // These two are about the old event itself: one would delete the new one
    // later (NIP-40), the other makes relays refuse it (NIP-70).
    tags: (newest?.tags ?? []).filter(
      ([name]) => name !== 'expiration' && name !== '-'
    ),
    created_at: Math.max(
      Math.floor(Date.now() / 1000),
      (newest?.created_at ?? 0) + 1,
      (shown?.createdAt ?? 0) + 1
    )
  }

  const signed = await signer.signEvent(template)

  await publishToRelays(signed, 'profile')

  const parsed = parseKind0Content(signed.pubkey, signed.content, {
    createdAt: signed.created_at
  })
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
  const sending = pool.publish(DEFAULT_NOSTR_RELAYS, signed as never)
  // The caller goes on at the first OK, but the sockets stay open until every
  // relay has answered: closing them then would leave the slower ones with the
  // old event. nostr-tools gives up on a relay that does not connect or answer.
  void Promise.allSettled(sending).then(() => {
    try {
      pool.close(DEFAULT_NOSTR_RELAYS)
    } catch {
      // best-effort cleanup — a closed pool can throw on already-closed sockets
    }
  })
  await Promise.any(sending).catch((err: unknown) => {
    const reasons = err instanceof AggregateError ? err.errors : [err]
    const detail = DEFAULT_NOSTR_RELAYS.map(
      (url, i) =>
        `${url.replace(/^wss:\/\//, '')}: ${
          (reasons[i] as Error | undefined)?.message ?? reasons[i]
        }`
    ).join('; ')
    throw new Error(`No Nostr relay accepted the ${what} (${detail})`)
  })
}

const READ_TIMEOUT_MS = 6_000

/**
 * The newest event of a replaceable `kind` for `pubkey`, and how many of the
 * default relays did not answer.
 */
async function readNewest(
  pubkey: string,
  kind: number
): Promise<{ newest: NostrEvent | null; missed: number }> {
  const { SimplePool } = await import('nostr-tools/pool')
  const pool = new SimplePool()
  try {
    const events: NostrEvent[] = []
    const answers = await Promise.all(
      DEFAULT_NOSTR_RELAYS.map(
        url =>
          new Promise<boolean>(resolve => {
            // nostr-tools reports a relay that stayed silent for `maxWait`
            // exactly like one that sent EOSE, so our own timer runs out first.
            const timer = setTimeout(() => resolve(false), READ_TIMEOUT_MS)
            pool.subscribeEose(
              [url],
              { kinds: [kind], authors: [pubkey], limit: 1 },
              {
                maxWait: READ_TIMEOUT_MS * 2,
                onevent: event => void events.push(event as NostrEvent),
                onclose: reasons => {
                  clearTimeout(timer)
                  resolve(
                    reasons.some(
                      r => r.reason === 'closed automatically on eose'
                    )
                  )
                }
              }
            )
          })
      )
    )
    return {
      newest: events.reduce<NostrEvent | null>(
        (newest, e) =>
          !newest || e.created_at > newest.created_at ? e : newest,
        null
      ),
      missed: answers.filter(answered => !answered).length
    }
  } finally {
    try {
      pool.close(DEFAULT_NOSTR_RELAYS)
    } catch {
      // best-effort cleanup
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
  const { newest, missed } = await readNewest(pubkey, IDENTITY_CLAIMS_KIND)
  if (!newest && missed === DEFAULT_NOSTR_RELAYS.length) {
    throw new Error('No Nostr relay answered')
  }
  return newest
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
