import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure'

const { publish, close } = vi.hoisted(() => ({
  publish: vi.fn(),
  close: vi.fn()
}))

// Relay sockets are the only thing replaced: signing and validation are real.
vi.mock('nostr-tools', async importActual => ({
  ...(await importActual<typeof import('nostr-tools')>()),
  SimplePool: class {
    publish = publish
    close = close
  }
}))

import {
  createZapReceipt,
  normalizeNostrPrivateKey,
  publishZapReceipt,
  validateZapRequest
} from '@/lib/proxy/nostr'

const senderKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const receiptKeyHex = 'c'.repeat(64)
const recipient = 'ab'.repeat(32)
const NOW = 1_700_000_000

function zapRequest(
  overrides: { kind?: number; created_at?: number; tags?: string[][] } = {}
) {
  return finalizeEvent(
    {
      kind: overrides.kind ?? 9734,
      created_at: overrides.created_at ?? NOW,
      content: '',
      tags: overrides.tags ?? [
        ['p', recipient],
        ['amount', '100000'],
        ['relays', 'wss://relay.example']
      ]
    },
    senderKey
  )
}

const validate = (event: ReturnType<typeof zapRequest>, nowSeconds = NOW) =>
  validateZapRequest({
    raw: JSON.stringify(event),
    amountMsats: 100_000,
    nowSeconds
  })

describe('receipt signer key', () => {
  it('accepts hex in any case and an nsec, and stores both as lowercase hex', () => {
    expect(normalizeNostrPrivateKey(`  ${'AB'.repeat(32)}\n`)).toBe(
      'ab'.repeat(32)
    )
    expect(normalizeNostrPrivateKey(nip19.nsecEncode(senderKey))).toBe(
      Buffer.from(senderKey).toString('hex')
    )
  })

  it('refuses a public key, so a receipt signer can never be set to an npub', () => {
    expect(() =>
      normalizeNostrPrivateKey(nip19.npubEncode(getPublicKey(senderKey)))
    ).toThrow('Receipt signer must be an nsec or 64-character hex key')
  })
})

describe('zap request validation edges', () => {
  it('rejects a body that is not JSON', () => {
    expect(() =>
      validateZapRequest({ raw: '{"kind":9734', amountMsats: 100_000 })
    ).toThrow('Zap request is not valid JSON')
  })

  it.each([
    ['ten minutes old', NOW - 600],
    ['dated ten minutes ahead', NOW + 600]
  ])('accepts a request %s, the edge of the allowed skew', (_case, at) => {
    expect(validate(zapRequest({ created_at: at })).relays).toEqual([
      'wss://relay.example'
    ])
  })

  it.each([
    ['one second past the allowed age', NOW - 601],
    ['one second too far in the future', NOW + 601]
  ])('rejects a request %s', (_case, at) => {
    expect(() => validate(zapRequest({ created_at: at }))).toThrow(
      'Zap request signature, kind, or timestamp is invalid'
    )
  })

  it('measures age against the real clock when the caller passes no time', () => {
    // Signed in 2023: long expired by now.
    expect(() =>
      validateZapRequest({
        raw: JSON.stringify(zapRequest()),
        amountMsats: 100_000
      })
    ).toThrow('Zap request signature, kind, or timestamp is invalid')
  })

  it.each([
    [
      'is validly signed but is not a zap request',
      { kind: 1 },
      'Zap request signature, kind, or timestamp is invalid'
    ],
    [
      'has a p tag with no public key',
      { tags: [['p'], ['relays', 'wss://relay.example']] },
      'Zap request must have exactly one p tag with a valid public key'
    ],
    [
      'states its amount in exponent notation',
      {
        tags: [
          ['p', recipient],
          ['amount', '1e5'],
          ['relays', 'wss://relay.example']
        ]
      },
      'Zap request amount does not match callback amount'
    ],
    [
      'names no relays',
      { tags: [['p', recipient]] },
      'Zap request must include at least one relay'
    ],
    [
      'names only relays that are not websockets',
      {
        tags: [
          ['p', recipient],
          ['relays', 'https://relay.example', 'not a url', 'wss://']
        ]
      },
      'Zap request must include at least one relay'
    ]
  ])('rejects a request that %s', (_case, overrides, message) => {
    expect(() => validate(zapRequest(overrides))).toThrow(message)
  })

  it('accepts a request without an amount tag and keeps at most eight distinct websocket relays', () => {
    const relays = Array.from(
      { length: 10 },
      (_, index) => `wss://relay-${index}.example`
    )
    const result = validate(
      zapRequest({
        tags: [
          ['p', recipient],
          ['relays', 'https://not-a-relay.example', ...relays]
        ]
      })
    )
    const repeated = validate(
      zapRequest({
        tags: [
          ['p', recipient],
          ['relays', relays[0], relays[0]]
        ]
      })
    )

    expect(result.relays).toEqual(relays.slice(0, 8))
    expect(repeated.relays).toEqual([relays[0]])
  })

  it('does not let a repeated relay use up one of the eight places', () => {
    const relays = Array.from(
      { length: 8 },
      (_, index) => `wss://relay-${index}.example`
    )

    const result = validate(
      zapRequest({
        tags: [
          ['p', recipient],
          ['relays', relays[0], ...relays]
        ]
      })
    )

    expect(result.relays).toEqual(relays)
  })
})

describe('zap receipt', () => {
  const request = zapRequest()
  const receiptInput = (overrides: Record<string, unknown> = {}) => ({
    zapRequest: request,
    zapRequestJson: JSON.stringify(request),
    payerInvoice: 'lnbc1payer',
    privateKeyHex: receiptKeyHex,
    createdAtSeconds: NOW,
    ...overrides
  })

  it('carries the payer preimage only when one is known', () => {
    const withProof = createZapReceipt(
      receiptInput({ payerPreimage: '01'.repeat(32) })
    )
    const withoutProof = createZapReceipt(receiptInput({ payerPreimage: null }))

    expect(withProof.tags).toContainEqual(['preimage', '01'.repeat(32)])
    expect(withoutProof.tags.some(tag => tag[0] === 'preimage')).toBe(false)
    expect(verifyEvent(withProof)).toBe(true)
  })

  it('produces the same event id for the same forwarding time, so a retry cannot issue a second receipt', () => {
    expect(createZapReceipt(receiptInput()).id).toBe(
      createZapReceipt(receiptInput()).id
    )
    expect(
      createZapReceipt(receiptInput({ createdAtSeconds: NOW + 1 })).id
    ).not.toBe(createZapReceipt(receiptInput()).id)
  })

  describe('publication', () => {
    beforeEach(() => {
      publish.mockReset()
      close.mockReset()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('fails without opening a relay when the request names none', async () => {
      const noRelays = zapRequest({ tags: [['p', recipient]] })

      await expect(
        publishZapReceipt(receiptInput({ zapRequest: noRelays }))
      ).rejects.toThrow('Zap request has no publish relays')
      expect(publish).not.toHaveBeenCalled()
    })

    it('succeeds once any websocket relay of the request takes the receipt', async () => {
      const multiRelay = zapRequest({
        tags: [
          ['p', recipient],
          [
            'relays',
            'wss://down.example',
            'https://not-a-relay.example',
            'ws://up.example'
          ]
        ]
      })
      publish.mockReturnValue([
        Promise.reject(new Error('connection refused')),
        Promise.resolve('ok')
      ])

      const receipt = await publishZapReceipt(
        receiptInput({
          zapRequest: multiRelay,
          zapRequestJson: JSON.stringify(multiRelay)
        })
      )

      const relays = ['wss://down.example', 'ws://up.example']
      expect(publish).toHaveBeenCalledWith(relays, receipt.event)
      expect(close).toHaveBeenCalledWith(relays)
      expect(receipt.event.kind).toBe(9735)
      expect(receipt.event.pubkey).toBe(
        getPublicKey(Buffer.from(receiptKeyHex, 'hex'))
      )
      expect(verifyEvent(receipt.event)).toBe(true)
      expect(JSON.parse(receipt.json).id).toBe(receipt.event.id)
    })

    it('fails and closes the relays when every relay refuses the receipt', async () => {
      publish.mockReturnValue([Promise.reject(new Error('blocked'))])

      await expect(publishZapReceipt(receiptInput())).rejects.toBeInstanceOf(
        AggregateError
      )
      expect(close).toHaveBeenCalledWith(['wss://relay.example'])
    })

    it('gives up after 30 seconds when no relay answers', async () => {
      vi.useFakeTimers()
      publish.mockReturnValue([new Promise(() => {})])

      const outcome = expect(publishZapReceipt(receiptInput())).rejects.toThrow(
        'Zap receipt relay publication timed out'
      )
      await vi.advanceTimersByTimeAsync(30_000)

      await outcome
      expect(close).toHaveBeenCalledWith(['wss://relay.example'])
    })
  })
})
