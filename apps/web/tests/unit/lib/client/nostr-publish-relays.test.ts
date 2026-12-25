import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NSecSigner } from '@nostrify/nostrify'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import {
  DEFAULT_NOSTR_RELAYS,
  ProfileUnreadableError
} from '@/lib/nostr/profile'

type CloseReason = { url: string; reason: string }
type Outcome = 'ok' | Error | string

const relay = vi.hoisted(() => ({
  /** Outcome per relay URL; anything not listed accepts. */
  outcomes: {} as Record<string, 'ok' | Error | string>,
  published: [] as { relays: string[]; event: any }[],
  closed: [] as string[][],
  closeThrows: false,
  claims: [] as any[],
  reasons: [] as { url: string; reason: string }[],
  /** Relays that connect and then never answer. */
  silent: [] as string[]
}))

vi.mock('nostr-tools/pool', () => ({
  SimplePool: class {
    publish(relays: string[], event: unknown) {
      relay.published.push({ relays, event })
      return relays.map(url => {
        const outcome: Outcome = relay.outcomes[url] ?? 'ok'
        return outcome === 'ok'
          ? Promise.resolve('ok')
          : Promise.reject(outcome)
      })
    }
    subscribeEose(
      relays: string[],
      _filter: unknown,
      params: {
        maxWait: number
        onevent: (e: unknown) => void
        onclose: (r: CloseReason[]) => void
      }
    ) {
      if (relay.silent.includes(relays[0])) {
        // What nostr-tools does when a relay says nothing for `maxWait`.
        const reason = 'closed automatically on eose'
        setTimeout(
          () => params.onclose([{ url: relays[0], reason }]),
          params.maxWait
        )
        return
      }
      relay.claims.forEach(e => params.onevent(e))
      params.onclose(relay.reasons)
    }
    close(relays: string[]) {
      relay.closed.push(relays)
      if (relay.closeThrows) throw new Error('socket already closed')
    }
  }
}))

import {
  fetchIdentityClaims,
  publishProfile,
  setNip05Claim
} from '@/lib/client/nostr-publish'

const secretKey = generateSecretKey()
const pubkey = getPublicKey(secretKey)
const signer = new NSecSigner(secretKey)

const EOSE = 'closed automatically on eose'

function refuseAll(reason: (url: string) => Outcome) {
  for (const url of DEFAULT_NOSTR_RELAYS) relay.outcomes[url] = reason(url)
}

beforeEach(() => {
  relay.outcomes = {}
  relay.published = []
  relay.closed = []
  relay.closeThrows = false
  relay.claims = []
  relay.reasons = [{ url: 'wss://a', reason: EOSE }]
  relay.silent = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('publishProfile', () => {
  it('signs a kind-0 with the patch merged over the current profile and returns it parsed', async () => {
    const current = {
      pubkey,
      npub: 'npub1x',
      name: 'alice',
      displayName: 'Alice',
      picture: 'https://img.test/old.png',
      banner: 'https://img.test/banner.png',
      about: 'old bio',
      nip05: 'alice@old.test',
      lud16: 'alice@old.test',
      website: 'https://alice.test',
      fetchedAt: 1
    }

    const profile = await publishProfile(signer, current, {
      about: 'new bio',
      lud16: 'alice@wallet.test'
    })

    expect(relay.published).toHaveLength(1)
    const { relays, event } = relay.published[0]
    expect(relays).toEqual(DEFAULT_NOSTR_RELAYS)
    expect(verifyEvent(event)).toBe(true)
    expect(event.kind).toBe(0)
    expect(event.pubkey).toBe(pubkey)
    // Nostr spells it display_name; untouched fields survive the edit.
    expect(JSON.parse(event.content)).toEqual({
      name: 'alice',
      display_name: 'Alice',
      picture: 'https://img.test/old.png',
      banner: 'https://img.test/banner.png',
      about: 'new bio',
      nip05: 'alice@old.test',
      lud16: 'alice@wallet.test',
      website: 'https://alice.test'
    })
    expect(profile).toMatchObject({
      pubkey,
      name: 'alice',
      displayName: 'Alice',
      about: 'new bio',
      lud16: 'alice@wallet.test'
    })
  })

  it('publishes only the given fields for a user with no profile yet', async () => {
    await publishProfile(signer, null, {
      name: 'bob',
      displayName: 'Bob',
      picture: 'https://img.test/bob.png',
      banner: 'https://img.test/b.png',
      nip05: 'bob@wallet.test',
      website: 'https://bob.test'
    })

    expect(JSON.parse(relay.published[0].event.content)).toEqual({
      name: 'bob',
      display_name: 'Bob',
      picture: 'https://img.test/bob.png',
      banner: 'https://img.test/b.png',
      nip05: 'bob@wallet.test',
      website: 'https://bob.test'
    })
  })

  it('succeeds when a single relay accepts and every other one refuses', async () => {
    refuseAll(() => new Error('blocked: not on the whitelist'))
    relay.outcomes[DEFAULT_NOSTR_RELAYS[3]] = 'ok'

    await expect(
      publishProfile(signer, null, { name: 'bob' })
    ).resolves.toMatchObject({ name: 'bob' })
  })

  it('fails naming each relay and its reason when all refuse or time out', async () => {
    refuseAll(url =>
      url === DEFAULT_NOSTR_RELAYS[0]
        ? new Error('publish timed out')
        : url === DEFAULT_NOSTR_RELAYS[1]
          ? 'rate-limited: slow down'
          : new Error('blocked: spam')
    )

    const err = await publishProfile(signer, null, { name: 'bob' }).catch(
      e => e
    )

    expect(err.message).toMatch(/^No Nostr relay accepted the profile \(/)
    expect(err.message).toContain(
      `${DEFAULT_NOSTR_RELAYS[0].replace('wss://', '')}: publish timed out`
    )
    expect(err.message).toContain(
      `${DEFAULT_NOSTR_RELAYS[1].replace('wss://', '')}: rate-limited: slow down`
    )
    expect(err.message).toContain(
      `${DEFAULT_NOSTR_RELAYS[4].replace('wss://', '')}: blocked: spam`
    )
  })

  const onRelays = (content: object, created_at = 1) => {
    relay.claims = [{ created_at, content: JSON.stringify(content) }]
  }
  const sent = () => JSON.parse(relay.published[0].event.content)

  it('keeps what is published when the form never got the profile', async () => {
    onRelays({
      name: 'alice',
      about: 'old bio',
      banner: 'https://img.test/banner.png',
      nip05: 'alice@old.test',
      lud16: 'alice@old.test',
      pronouns: 'she/her'
    })

    await publishProfile(signer, null, {
      name: 'Alice',
      displayName: 'Alice',
      about: ''
    })

    expect(sent()).toEqual({
      name: 'Alice',
      display_name: 'Alice',
      about: 'old bio',
      banner: 'https://img.test/banner.png',
      nip05: 'alice@old.test',
      lud16: 'alice@old.test',
      pronouns: 'she/her'
    })
  })

  it('writes only what was edited over the newest published profile', async () => {
    onRelays({ name: 'alice', about: 'changed elsewhere', lud16: 'new@a.test' })

    await publishProfile(
      signer,
      {
        pubkey,
        npub: 'npub1x',
        name: 'alice',
        about: 'old bio',
        lud16: 'old@a.test',
        website: 'https://removed.test',
        fetchedAt: 1
      },
      { name: 'bob', about: 'old bio' }
    )

    expect(sent()).toEqual({
      name: 'bob',
      about: 'changed elsewhere',
      lud16: 'new@a.test'
    })
  })

  it('clears a field the user emptied', async () => {
    onRelays({ name: 'alice', about: 'old bio' })

    await publishProfile(
      signer,
      { pubkey, npub: 'npub1x', about: 'old bio', fetchedAt: 1 },
      { about: '' }
    )

    expect(sent()).toEqual({ name: 'alice', about: '' })
  })

  it('signs after the published event, so relays take it as the newer one', async () => {
    const later = Math.floor(Date.now() / 1000) + 1000
    onRelays({ name: 'alice' }, later)

    await publishProfile(signer, null, { name: 'bob' })

    expect(relay.published[0].event.created_at).toBe(later + 1)
  })

  it('publishes nothing when most relays did not say whether a profile exists', async () => {
    vi.useFakeTimers()
    relay.silent = DEFAULT_NOSTR_RELAYS.slice(0, 3)

    const outcome = expect(
      publishProfile(signer, null, { name: 'bob' })
    ).rejects.toThrow(ProfileUnreadableError)
    await vi.runAllTimersAsync()
    await outcome

    expect(relay.published).toEqual([])
  })

  it('lets a new user publish when a minority of relays is silent', async () => {
    vi.useFakeTimers()
    relay.silent = DEFAULT_NOSTR_RELAYS.slice(0, 2)

    const publishing = publishProfile(signer, null, { name: 'bob' })
    await vi.runAllTimersAsync()

    await expect(publishing).resolves.toMatchObject({ name: 'bob' })
  })

  it('publishes nothing when a known profile is missing and a relay is silent', async () => {
    vi.useFakeTimers()
    relay.silent = DEFAULT_NOSTR_RELAYS.slice(0, 1)

    const outcome = expect(
      publishProfile(
        signer,
        { pubkey, npub: 'npub1x', name: 'alice', fetchedAt: 1 },
        { about: 'new bio' }
      )
    ).rejects.toThrow(ProfileUnreadableError)
    await vi.runAllTimersAsync()
    await outcome

    expect(relay.published).toEqual([])
  })

  it('closes the relay sockets after a successful publish', async () => {
    await publishProfile(signer, null, { name: 'bob' })

    // One pool to read the current profile, one to publish: both closed.
    expect(relay.closed).toEqual([DEFAULT_NOSTR_RELAYS, DEFAULT_NOSTR_RELAYS])
  })

  it('closes the relay sockets when every relay refused', async () => {
    refuseAll(() => new Error('blocked'))

    await expect(publishProfile(signer, null, { name: 'bob' })).rejects.toThrow(
      'No Nostr relay accepted the profile'
    )

    // One pool to read the current profile, one to publish: both closed.
    expect(relay.closed).toEqual([DEFAULT_NOSTR_RELAYS, DEFAULT_NOSTR_RELAYS])
  })

  it('does not turn a published profile into a failure when closing the sockets throws', async () => {
    relay.closeThrows = true

    await expect(
      publishProfile(signer, null, { name: 'bob' })
    ).resolves.toMatchObject({ name: 'bob' })
  })

  it('publishes nothing when the signer refuses to sign', async () => {
    const refusing = {
      getPublicKey: async () => pubkey,
      signEvent: async () => {
        throw new Error('User rejected the request')
      }
    } as unknown as NSecSigner

    await expect(
      publishProfile(refusing, null, { name: 'bob' })
    ).rejects.toThrow('User rejected the request')

    expect(relay.published).toEqual([])
  })

  it('fails loudly when the signer hands back content that is not the profile', async () => {
    const tampering = {
      getPublicKey: async () => pubkey,
      signEvent: async (template: object) => ({
        ...template,
        pubkey,
        id: 'id',
        sig: 'sig',
        content: 'not json'
      })
    } as unknown as NSecSigner

    await expect(
      publishProfile(tampering, null, { name: 'bob' })
    ).rejects.toThrow(
      'Published profile but failed to parse the signed content back'
    )
  })
})

describe('setNip05Claim', () => {
  it('reports the refusal after signing when no relay accepts the claim', async () => {
    refuseAll(() => new Error('blocked'))
    const onSigned = vi.fn()

    await expect(
      setNip05Claim(signer, 'bob@example.com', true, { onSigned })
    ).rejects.toThrow('No Nostr relay accepted the identity claim')

    expect(onSigned).toHaveBeenCalledOnce()
    // One pool to read the current claims, one to publish: both closed.
    expect(relay.closed).toEqual([DEFAULT_NOSTR_RELAYS, DEFAULT_NOSTR_RELAYS])
  })

  it('starts a fresh claims event when the user has none', async () => {
    const before = Math.floor(Date.now() / 1000)

    const signed = await setNip05Claim(signer, 'bob@example.com', true)

    expect(verifyEvent(signed as never)).toBe(true)
    expect(signed).toMatchObject({
      kind: 10011,
      content: '',
      tags: [['i', 'nip05:example.com', 'bob']]
    })
    expect(signed!.created_at).toBeGreaterThanOrEqual(before)
  })
})

describe('fetchIdentityClaims', () => {
  it('closes the relay sockets whether or not a relay answered', async () => {
    await fetchIdentityClaims(pubkey)

    relay.reasons = [{ url: 'wss://a', reason: 'connection timed out' }]
    await expect(fetchIdentityClaims(pubkey)).rejects.toThrow(
      'No Nostr relay answered'
    )

    expect(relay.closed).toEqual([DEFAULT_NOSTR_RELAYS, DEFAULT_NOSTR_RELAYS])
  })

  it('does not take relays that stayed silent for an empty answer', async () => {
    vi.useFakeTimers()
    relay.silent = DEFAULT_NOSTR_RELAYS

    const outcome = expect(fetchIdentityClaims(pubkey)).rejects.toThrow(
      'No Nostr relay answered'
    )
    await vi.runAllTimersAsync()
    await outcome
  })

  it('returns an event a relay delivered even if that relay then timed out', async () => {
    relay.reasons = [{ url: 'wss://a', reason: 'connection timed out' }]
    relay.claims = [{ created_at: 7, tags: [], content: 'kept' }]

    await expect(fetchIdentityClaims(pubkey)).resolves.toMatchObject({
      content: 'kept'
    })
  })

  it('does not fail the read when closing the sockets throws', async () => {
    relay.closeThrows = true

    await expect(fetchIdentityClaims(pubkey)).resolves.toBeNull()
  })
})
