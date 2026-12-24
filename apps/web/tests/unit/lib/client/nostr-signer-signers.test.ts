import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent
} from 'nostr-tools/pure'
import { bytesToHex } from 'nostr-tools/utils'
import * as nip04 from 'nostr-tools/nip04'
import * as nip44 from 'nostr-tools/nip44'
import { hexToNsec } from '@/lib/nostr'

type Encryption = 'nip44' | 'nip04'

interface Sub {
  relays: string[]
  filter: Record<string, unknown>
  handlers: {
    onevent: (event: {
      content: string
      pubkey: string
    }) => void | Promise<void>
    onclose?: () => void
  }
  closed: boolean
}

// The relays: subscriptions the signer opened and what happens to an event
// it publishes. Encryption and signatures are real on both ends.
const net = vi.hoisted(() => ({
  subs: [] as Sub[],
  published: [] as { relays: string[]; event: any }[],
  onPublish: (relays: string[], _event: any): Promise<string>[] =>
    relays.map(() => Promise.resolve('ok'))
}))

vi.mock('nostr-tools', async importOriginal => ({
  ...(await importOriginal<typeof import('nostr-tools')>()),
  SimplePool: class {
    subscribe(
      relays: string[],
      filter: Record<string, unknown>,
      handlers: Sub['handlers']
    ) {
      const sub: Sub = { relays, filter, handlers, closed: false }
      net.subs.push(sub)
      return {
        close: () => {
          sub.closed = true
        }
      }
    }
    publish(relays: string[], event: unknown) {
      net.published.push({ relays, event })
      return net.onPublish(relays, event)
    }
  }
}))

import {
  DEFAULT_NOSTR_CONNECT_RELAYS,
  createBrowserSigner,
  createBunkerSigner,
  createNostrConnectSigner,
  createNsecSigner,
  hasBrowserExtension
} from '@/lib/client/nostr-signer'

// ─── A remote signer (bunker) holding the user's key ──────────────────────

const remoteSk = generateSecretKey()
const remotePk = getPublicKey(remoteSk)
const userSk = generateSecretKey()
const userPk = getPublicKey(userSk)

interface RpcRequest {
  id: string
  method: string
  params: string[]
  encryption: Encryption
}

type Answer = { result?: string; error?: string } | undefined

const honest = (request: RpcRequest): Answer => {
  switch (request.method) {
    case 'connect':
      return { result: 'ack' }
    case 'get_public_key':
      return { result: userPk }
    case 'sign_event':
      return {
        result: JSON.stringify(
          finalizeEvent(JSON.parse(request.params[0]), userSk)
        )
      }
    default:
      return { result: `${request.method}(${request.params.join(',')})` }
  }
}

const remote = {
  requests: [] as RpcRequest[],
  handle: honest as (request: RpcRequest) => Answer
}

const conversation = (peer: string) =>
  nip44.v2.utils.getConversationKey(remoteSk, peer)

/** Hands an event to every live subscription, like a relay would. */
async function emit(event: { content: string; pubkey: string }) {
  for (const sub of net.subs.filter(s => !s.closed)) {
    await sub.handlers.onevent(event)
  }
}

/** The bunker answers `clientPubkey`, encrypted the way it was spoken to. */
async function deliver(
  clientPubkey: string,
  payload: object,
  encryption: Encryption = 'nip44'
) {
  const text = JSON.stringify(payload)
  const content =
    encryption === 'nip04'
      ? await nip04.encrypt(remoteSk, clientPubkey, text)
      : nip44.v2.encrypt(text, conversation(clientPubkey))
  await emit({ content, pubkey: remotePk })
}

/** The bunker reads a request event and answers it through the relay. */
async function receive(event: { content: string; pubkey: string }) {
  const encryption: Encryption = event.content.includes('?iv=')
    ? 'nip04'
    : 'nip44'
  const plaintext =
    encryption === 'nip04'
      ? await nip04.decrypt(remoteSk, event.pubkey, event.content)
      : nip44.v2.decrypt(event.content, conversation(event.pubkey))
  const request: RpcRequest = { ...JSON.parse(plaintext), encryption }
  remote.requests.push(request)
  const answer = remote.handle(request)
  if (answer)
    await deliver(event.pubkey, { id: request.id, ...answer }, encryption)
}

const RELAYS = ['wss://relay.one.test', 'wss://relay.two.test']
const bunkerUrl = (secret?: string) =>
  `bunker://${remotePk}?${RELAYS.map(r => `relay=${encodeURIComponent(r)}`).join('&')}${
    secret ? `&secret=${secret}` : ''
  }`

/** Whatever a rejection carries (Error, string, AggregateError), as text. */
const reasonOf = (e: any): string =>
  [e?.message ?? e, ...(e?.errors ?? []).map((x: any) => x?.message ?? x)].join(
    ' | '
  )

const lastRequest = () => remote.requests[remote.requests.length - 1]

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  net.subs = []
  net.published = []
  net.onPublish = (relays, event) => {
    void receive(event)
    return relays.map(() => Promise.resolve('ok'))
  }
  remote.requests = []
  remote.handle = honest
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createNsecSigner', () => {
  const hex = bytesToHex(userSk)

  it.each([
    ['an nsec', hexToNsec(hex)],
    ['a 64-char hex key', hex]
  ])('builds a working signer from %s', async (_label, key) => {
    const signer = createNsecSigner(key)

    expect(await signer.getPublicKey()).toBe(userPk)
    const signed = await signer.signEvent({
      kind: 1,
      content: 'hi',
      tags: [],
      created_at: 1
    })
    expect(verifyEvent(signed)).toBe(true)
    expect(signed.pubkey).toBe(userPk)
  })

  it.each([
    ['an empty string', ''],
    [
      'a public key (npub)',
      'npub1sn0wdenkukak0d9dfczzeacvhkrgz92ak56egt7vdgzn8pv2wfqqhrjdv9'
    ],
    ['a truncated hex key', 'a'.repeat(63)],
    ['a mistyped nsec', 'nsec1notarealkey']
  ])('refuses %s', (_label, key) => {
    expect(() => createNsecSigner(key)).toThrow(
      'Invalid private key — enter an nsec or 64-char hex key'
    )
  })

  it('keeps the key in memory only: nothing is written to browser storage or cookies', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const cookies = document.cookie

    createNsecSigner(hex)
    createNsecSigner(hexToNsec(hex))

    expect(setItem).not.toHaveBeenCalled()
    expect(document.cookie).toBe(cookies)
  })
})

describe('createBrowserSigner', () => {
  it('fails with a clear message when no NIP-07 extension is installed', () => {
    expect(hasBrowserExtension()).toBe(false)
    expect(() => createBrowserSigner()).toThrow(
      'No Nostr browser extension detected'
    )
  })

  it('signs through the extension when one is installed', async () => {
    const signed = finalizeEvent(
      { kind: 1, content: 'hi', tags: [], created_at: 1 },
      userSk
    )
    const extension = {
      getPublicKey: vi.fn(async () => userPk),
      signEvent: vi.fn(async () => signed)
    }
    vi.stubGlobal('nostr', extension)

    expect(hasBrowserExtension()).toBe(true)
    const signer = createBrowserSigner()

    expect(await signer.getPublicKey()).toBe(userPk)
    const template = { kind: 1, content: 'hi', tags: [], created_at: 1 }
    expect(await signer.signEvent(template)).toEqual(signed)
    expect(extension.signEvent).toHaveBeenCalledWith(template)
  })

  it('passes on the rejection when the user denies the extension prompt', async () => {
    vi.stubGlobal('nostr', {
      getPublicKey: async () => {
        throw new Error('User rejected')
      },
      signEvent: async () => {
        throw new Error('User rejected')
      }
    })
    const signer = createBrowserSigner()

    await expect(signer.getPublicKey()).rejects.toThrow('User rejected')
    await expect(
      signer.signEvent({ kind: 1, content: '', tags: [], created_at: 1 })
    ).rejects.toThrow('User rejected')
  })

  it('refuses an unsigned event handed back by a broken extension', async () => {
    vi.stubGlobal('nostr', {
      getPublicKey: async () => userPk,
      signEvent: async (template: object) => template
    })

    await expect(
      createBrowserSigner().signEvent({
        kind: 1,
        content: '',
        tags: [],
        created_at: 1
      })
    ).rejects.toThrow(/signing failed/)
  })
})

describe('createBunkerSigner', () => {
  it('refuses a bunker URL without relays before opening any connection', async () => {
    await expect(createBunkerSigner(`bunker://${remotePk}`)).rejects.toThrow(
      'Invalid bunker URL'
    )

    expect(net.subs).toEqual([])
    expect(net.published).toEqual([])
  })

  it('connects by sending the one-time secret, encrypted, to the bunker over its relays', async () => {
    const signer = await createBunkerSigner(bunkerUrl('s3cret'))

    expect(signer.getPublicKey).toEqual(expect.any(Function))
    expect(remote.requests).toEqual([
      expect.objectContaining({
        method: 'connect',
        params: [remotePk, 's3cret'],
        encryption: 'nip44'
      })
    ])
    const { relays, event } = net.published[0]
    expect(relays).toEqual(RELAYS)
    expect(verifyEvent(event)).toBe(true)
    expect(event.kind).toBe(24133)
    expect(event.tags).toEqual([['p', remotePk]])
    // On the wire the secret is ciphertext only.
    expect(event.content).not.toContain('s3cret')
    // It listens only for the bunker's answers addressed to this session.
    expect(net.subs[0].relays).toEqual(RELAYS)
    expect(net.subs[0].filter).toMatchObject({
      kinds: [24133],
      authors: [remotePk],
      '#p': [event.pubkey]
    })
  })

  it('uses a throwaway session key, never the same one twice', async () => {
    await createBunkerSigner(bunkerUrl())
    await createBunkerSigner(bunkerUrl())

    const [first, second] = net.published.map(p => p.event.pubkey)
    expect(first).not.toBe(second)
    expect(first).not.toBe(userPk)
    expect(remote.requests[0].params).toEqual([remotePk, ''])
  })

  it('fails with a timeout when the bunker never answers', async () => {
    remote.handle = () => undefined

    await expect(
      createBunkerSigner(bunkerUrl(), { timeout: 30 })
    ).rejects.toThrow('Bunker connection timed out after 0.03s')
  })

  // Correct: a connection attempt that timed out stops listening on the
  // relays, like the nostrconnect flow does. Today the subscription is left
  // open with the connect request still pending.
  it.fails(
    'stops listening on the relays after a connection timeout',
    async () => {
      remote.handle = () => undefined
      await createBunkerSigner(bunkerUrl(), { timeout: 30 }).catch(() => {})

      expect(net.subs.map(s => s.closed)).toEqual([true])
    }
  )

  it('fails with the bunker’s reason when it refuses the connection', async () => {
    remote.handle = () => ({ error: 'invalid secret' })

    const err = await createBunkerSigner(bunkerUrl('wrong')).catch(e => e)

    expect(reasonOf(err)).toContain('invalid secret')
  })

  it('fails instead of waiting when no relay takes the connect request', async () => {
    net.onPublish = relays =>
      relays.map(() => Promise.reject(new Error('relay unreachable')))

    const err = await createBunkerSigner(bunkerUrl(), { timeout: 2_000 }).catch(
      e => e
    )

    expect(reasonOf(err)).toContain('relay unreachable')
    expect(reasonOf(err)).not.toContain('timed out')
  })

  it('connects when only one of the relays takes the request', async () => {
    net.onPublish = (relays, event) => {
      void receive(event)
      return relays.map((_, i) =>
        i === 1 ? Promise.resolve('ok') : Promise.reject(new Error('down'))
      )
    }

    await expect(createBunkerSigner(bunkerUrl())).resolves.toBeDefined()
  })
})

describe('a connected bunker signer', () => {
  const template = { kind: 1, content: 'gm', tags: [], created_at: 1 }

  it('asks the bunker for the user’s public key once and remembers it', async () => {
    const signer = await createBunkerSigner(bunkerUrl())

    expect(await signer.getPublicKey()).toBe(userPk)
    expect(await signer.getPublicKey()).toBe(userPk)

    expect(
      remote.requests.filter(r => r.method === 'get_public_key')
    ).toHaveLength(1)
  })

  it('returns the event the bunker signed for the requested template', async () => {
    const signer = await createBunkerSigner(bunkerUrl())

    const signed = await signer.signEvent(template)

    expect(JSON.parse(lastRequest().params[0])).toEqual(template)
    expect(verifyEvent(signed)).toBe(true)
    expect(signed).toMatchObject({ ...template, pubkey: userPk })
  })

  it('refuses an event the bunker returned with an invalid signature', async () => {
    const signer = await createBunkerSigner(bunkerUrl())
    remote.handle = request => ({
      result: JSON.stringify({
        ...finalizeEvent(JSON.parse(request.params[0]), userSk),
        sig: '0'.repeat(128)
      })
    })

    await expect(signer.signEvent(template)).rejects.toThrow(
      'Event returned from bunker is improperly signed'
    )
  })

  it('fails with the bunker’s reason when the user denies the signature', async () => {
    const signer = await createBunkerSigner(bunkerUrl())
    remote.handle = () => ({ error: 'user denied the request' })

    const err = await signer.signEvent(template).catch(e => e)

    expect(reasonOf(err)).toContain('user denied the request')
  })

  it('fails instead of waiting when the relays drop a later request', async () => {
    const signer = await createBunkerSigner(bunkerUrl())
    net.onPublish = relays =>
      relays.map(() => Promise.reject(new Error('relay unreachable')))

    const err = await signer.signEvent(template).catch(e => e)

    expect(reasonOf(err)).toContain('relay unreachable')
  })

  it.each([
    ['nip04', 'encrypt'],
    ['nip04', 'decrypt'],
    ['nip44', 'encrypt'],
    ['nip44', 'decrypt']
  ] as const)(
    'delegates %s %s to the bunker, which holds the key',
    async (nip, op) => {
      const signer = await createBunkerSigner(bunkerUrl())
      const peer = 'f'.repeat(64)

      const result = await signer[nip]![op](peer, 'payload')

      expect(lastRequest()).toMatchObject({
        method: `${nip}_${op}`,
        params: [peer, 'payload']
      })
      expect(result).toBe(`${nip}_${op}(${peer},payload)`)
    }
  )

  it('is not fooled by unreadable events or answers meant for another request', async () => {
    const signer = await createBunkerSigner(bunkerUrl())
    remote.handle = () => undefined
    const pending = signer.getPublicKey()
    await vi.waitFor(() => expect(lastRequest().method).toBe('get_public_key'))
    const client = net.published[net.published.length - 1].event.pubkey

    await emit({ content: 'not-encrypted-for-us', pubkey: remotePk })
    await deliver(client, { id: 'someone-else-7', result: 'f'.repeat(64) })
    let settled = false
    void pending.then(() => (settled = true))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    await deliver(client, { id: lastRequest().id, result: userPk })

    await expect(pending).resolves.toBe(userPk)
    expect(warn).toHaveBeenCalled()
  })

  it('listens again after the relays drop the subscription, so later requests still get answered', async () => {
    const signer = await createBunkerSigner(bunkerUrl())
    net.subs[0].closed = true
    net.subs[0].handlers.onclose?.()

    await expect(signer.getPublicKey()).resolves.toBe(userPk)

    expect(net.subs.map(s => s.closed)).toEqual([true, false])
  })
})

describe('createNostrConnectSigner', () => {
  /** Shows the QR and waits until the app is listening for the signer. */
  async function showQr(opts: Parameters<typeof createNostrConnectSigner>[0]) {
    let uri = ''
    const pending = createNostrConnectSigner({
      ...opts,
      onURI: generated => {
        uri = generated
      }
    })
    const outcome = pending.then(
      () => 'connected',
      (e: Error) => e.message
    )
    await vi.waitFor(() => {
      expect(uri).not.toBe('')
      expect(net.subs).toHaveLength(1)
    })
    const [client, query] = uri.slice('nostrconnect://'.length).split('?')
    const params = new URLSearchParams(query)
    return { pending, outcome, client, params }
  }

  it('advertises its session key, the default relays, a secret and the app name in the QR', async () => {
    const controller = new AbortController()
    const { outcome, client, params } = await showQr({
      signal: controller.signal
    })

    expect(client).toMatch(/^[0-9a-f]{64}$/)
    expect(params.getAll('relay')).toEqual(DEFAULT_NOSTR_CONNECT_RELAYS)
    expect(params.get('secret')).toMatch(/^[0-9a-f]{16}$/)
    expect(params.get('name')).toBe('LaWallet')
    expect(net.subs[0].relays).toEqual(DEFAULT_NOSTR_CONNECT_RELAYS)
    expect(net.subs[0].filter).toMatchObject({ '#p': [client] })

    controller.abort()
    expect(await outcome).toBe('Connection aborted')
  })

  it('uses the relays and app name it is given', async () => {
    const controller = new AbortController()
    const { outcome, params } = await showQr({
      relays: ['wss://relay.test'],
      appName: 'Community Wallet',
      signal: controller.signal
    })

    expect(params.getAll('relay')).toEqual(['wss://relay.test'])
    expect(params.get('name')).toBe('Community Wallet')

    controller.abort()
    await outcome
  })

  it.each(['ack', 'a-guessed-secret'])(
    'does not accept a connection answer of "%s" in place of the secret from the QR',
    async result => {
      const { outcome, client } = await showQr({
        relays: ['wss://relay.test'],
        timeout: 80
      })

      await deliver(client, { id: 'c1', result })

      expect(await outcome).toBe('Connection timed out')
      // Never moved on to a signing session with the impostor.
      expect(net.subs).toHaveLength(1)
      expect(net.published).toEqual([])
    }
  )

  it('keeps waiting through an event it cannot decrypt, then connects', async () => {
    const { pending, client, params } = await showQr({
      relays: ['wss://relay.test'],
      timeout: 2_000
    })

    await emit({ content: 'garbage', pubkey: remotePk })
    await deliver(client, { id: 'c1', result: params.get('secret') })

    const signer = await pending
    expect(await signer.getPublicKey()).toBe(userPk)
    expect(warn).toHaveBeenCalled()
  })

  it.each(['nip04', 'nip44'] as const)(
    'keeps talking %s to a signer that connected with it',
    async encryption => {
      const { pending, client, params } = await showQr({
        relays: ['wss://relay.test'],
        timeout: 2_000
      })

      await deliver(
        client,
        { id: 'c1', result: params.get('secret') },
        encryption
      )
      const signer = await pending
      const signed = await signer.signEvent({
        kind: 1,
        content: 'gm',
        tags: [],
        created_at: 1
      })

      expect(verifyEvent(signed)).toBe(true)
      expect(lastRequest()).toMatchObject({ method: 'sign_event', encryption })
      // Requests go to the signer that answered the QR, on the QR's relays.
      const { relays, event } = net.published[net.published.length - 1]
      expect(relays).toEqual(['wss://relay.test'])
      expect(event.tags).toEqual([['p', remotePk]])
      expect(event.pubkey).toBe(client)
    }
  )
})
