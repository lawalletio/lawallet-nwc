import { beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { nip19 } from 'nostr-tools'
import { server } from '@/tests/mocks/server'

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', async original =>
  (await import('@/tests/helpers/msw-builtins')).interceptable(
    await original<typeof import('node:https')>()
  )
)

import {
  resolveVoucherSender,
  resolveVoucherSenders
} from '@/lib/vouchers/sender'

const ALICE = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const NIP05 = 'https://example.com/.well-known/nostr.json'

/** Serves `names` for example.com and records the `name` each lookup asked for. */
function nip05(names: Record<string, string>) {
  const asked: (string | null)[] = []
  server.use(
    http.get(NIP05, ({ request }) => {
      asked.push(new URL(request.url).searchParams.get('name'))
      return HttpResponse.json({ names })
    })
  )
  return asked
}

beforeEach(() => {
  lookup.mockReset()
  lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
})

describe('resolveVoucherSender', () => {
  it('takes a hex pubkey as it is, lowercased, without any network call', async () => {
    await expect(
      resolveVoucherSender(` ${ALICE.toUpperCase()} `)
    ).resolves.toBe(ALICE)
    expect(lookup).not.toHaveBeenCalled()
  })

  it('decodes an npub', async () => {
    await expect(resolveVoucherSender(nip19.npubEncode(ALICE))).resolves.toBe(
      ALICE
    )
  })

  it('resolves a NIP-05 identifier whatever the case of its name', async () => {
    const asked = nip05({ alice: ALICE })

    await expect(resolveVoucherSender('Alice@example.com')).resolves.toBe(ALICE)
    expect(asked).toEqual(['Alice'])
  })

  it('accepts a NIP-05 document that lists the key as an npub', async () => {
    nip05({ alice: nip19.npubEncode(ALICE) })

    await expect(resolveVoucherSender('alice@example.com')).resolves.toBe(ALICE)
  })

  it.each([
    ['is blank', '   '],
    ['is neither a key nor an identifier', 'not a sender'],
    [
      'is an nsec, which must never be accepted as a sender',
      nip19.nsecEncode(new Uint8Array(32).fill(7))
    ]
  ])('does not resolve an entry that %s', async (_label, entry) => {
    await expect(resolveVoucherSender(entry)).resolves.toBeNull()
    expect(lookup).not.toHaveBeenCalled()
  })

  it('does not resolve a name the domain does not list', async () => {
    nip05({ carol: BOB })

    await expect(resolveVoucherSender('alice@example.com')).resolves.toBeNull()
  })

  it('does not resolve a name whose listed value is not a pubkey', async () => {
    nip05({ alice: 'not-a-key' })

    await expect(resolveVoucherSender('alice@example.com')).resolves.toBeNull()
  })

  it.each([
    ['is unreachable', () => HttpResponse.error()],
    ['answers something that is not JSON', () => HttpResponse.text('nope')],
    ['answers JSON with no names', () => HttpResponse.json({})]
  ])('does not resolve when the domain %s', async (_label, answer) => {
    server.use(http.get(NIP05, answer))

    await expect(resolveVoucherSender('alice@example.com')).resolves.toBeNull()
  })

  it('never calls a NIP-05 domain that resolves to a private network in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    lookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }])
    const asked = nip05({ alice: ALICE })

    try {
      await expect(
        resolveVoucherSender('alice@example.com')
      ).resolves.toBeNull()
      expect(asked).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('resolveVoucherSenders', () => {
  it('reports the entries it could not resolve instead of dropping them silently', async () => {
    nip05({ alice: ALICE })

    await expect(
      resolveVoucherSenders([
        BOB,
        'alice@example.com',
        'typo@example.com',
        'junk'
      ])
    ).resolves.toEqual({
      pubkeys: [BOB, ALICE],
      unresolved: ['typo@example.com', 'junk']
    })
  })

  it('keeps one key when an npub and a NIP-05 name the same sender', async () => {
    nip05({ alice: ALICE })

    const { pubkeys, unresolved } = await resolveVoucherSenders([
      nip19.npubEncode(ALICE),
      'alice@example.com',
      ALICE
    ])

    expect(pubkeys).toEqual([ALICE])
    expect(unresolved).toEqual([])
  })

  it('resolves an empty allowlist to nothing', async () => {
    await expect(resolveVoucherSenders([])).resolves.toEqual({
      pubkeys: [],
      unresolved: []
    })
  })
})
