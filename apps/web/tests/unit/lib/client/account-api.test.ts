import { describe, it, expect, vi, beforeEach } from 'vitest'
import { http, HttpResponse } from 'msw'
import { NSecSigner } from '@nostrify/nostrify'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { server } from '@/tests/mocks/server'

// happy-dom has no WebAuthn: the assertion is stubbed, the key derivation and
// everything after it run for real.
vi.mock('@/lib/client/passkey-prf', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-prf')>()),
  getPrfAssertion: vi.fn()
}))

import { derivePrfNsecHex, getPrfAssertion } from '@/lib/client/passkey-prf'
import { getPublicKeyFromPrivate } from '@/lib/nostr'
import {
  commitMerge,
  fetchMergePreview,
  proveNostrKey,
  provePasskeyAccount
} from '@/lib/client/account-api'

const TOKEN = 'session-jwt'
const BEGIN = '/api/account/identities/link/begin'
const VERIFY = '/api/account/identities/link/verify'

const secretKey = generateSecretKey()
const signer = new NSecSigner(secretKey)

interface Seen {
  path: string
  auth: string | null
  contentType: string | null
  raw: string
  body: any
}

/** Serves the link endpoints and records every request the helper makes. */
function serveLink(verifyResponse?: () => Response) {
  const seen: Seen[] = []
  const record = async (request: Request) => {
    const raw = await request.text()
    seen.push({
      path: new URL(request.url).pathname,
      auth: request.headers.get('authorization'),
      contentType: request.headers.get('content-type'),
      raw,
      body: JSON.parse(raw)
    })
  }
  server.use(
    http.post(BEGIN, async ({ request }) => {
      await record(request)
      return HttpResponse.json({ challenge: 'chal-1', nonce: 'nonce-1' })
    }),
    http.post(VERIFY, async ({ request }) => {
      await record(request)
      return (
        verifyResponse?.() ??
        HttpResponse.json({ status: 'linked', pubkey: 'pk' })
      )
    })
  )
  return seen
}

beforeEach(() => {
  vi.mocked(getPrfAssertion).mockReset()
})

describe('proveNostrKey', () => {
  it('signs the challenge nonce as a link proof and submits it with the session token', async () => {
    const seen = serveLink()

    const result = await proveNostrKey(TOKEN, signer, 'Laptop key')

    expect(result).toEqual({ status: 'linked', pubkey: 'pk' })
    expect(seen.map(s => s.path)).toEqual([BEGIN, VERIFY])
    for (const request of seen) {
      expect(request.auth).toBe(`Bearer ${TOKEN}`)
      expect(request.contentType).toBe('application/json')
    }
    expect(seen[0].body).toEqual({ method: 'nostr' })

    const { event, ...rest } = seen[1].body
    expect(rest).toEqual({
      method: 'nostr',
      challenge: 'chal-1',
      label: 'Laptop key'
    })
    expect(verifyEvent(event)).toBe(true)
    expect(event.pubkey).toBe(getPublicKey(secretKey))
    expect(event.kind).toBe(22242)
    expect(event.tags).toEqual([['challenge', 'nonce-1']])
    // Bound to its purpose, so a relay AUTH event cannot be replayed here.
    expect(event.content).toBe('lawallet:link-identity')
  })

  it('omits the label when none is given', async () => {
    const seen = serveLink()

    await proveNostrKey(TOKEN, signer)

    expect(seen[1].body).not.toHaveProperty('label')
  })

  it('never asks the signer to sign when the challenge is refused', async () => {
    const verify = vi.fn()
    server.use(
      http.post(BEGIN, () =>
        HttpResponse.json(
          { error: { message: 'Too many attempts' } },
          { status: 429 }
        )
      ),
      http.post(VERIFY, () => {
        verify()
        return HttpResponse.json({})
      })
    )
    const signEvent = vi.fn()

    await expect(
      proveNostrKey(TOKEN, { signEvent } as unknown as NSecSigner)
    ).rejects.toThrow('Too many attempts')

    expect(signEvent).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
  })

  it('submits no proof when the signer refuses to sign', async () => {
    const seen = serveLink()
    const refusing = {
      signEvent: async () => {
        throw new Error('User rejected the request')
      }
    } as unknown as NSecSigner

    await expect(proveNostrKey(TOKEN, refusing)).rejects.toThrow(
      'User rejected the request'
    )

    expect(seen.map(s => s.path)).toEqual([BEGIN])
  })

  it('rejects with the server message when the proof is refused', async () => {
    serveLink(() =>
      HttpResponse.json(
        { error: { message: 'Challenge expired' } },
        { status: 400 }
      )
    )

    await expect(proveNostrKey(TOKEN, signer)).rejects.toThrow(
      'Challenge expired'
    )
  })

  it('names the status when the error body is not JSON', async () => {
    serveLink(() => new HttpResponse('Bad gateway', { status: 502 }))

    await expect(proveNostrKey(TOKEN, signer)).rejects.toThrow(
      'Request failed (502)'
    )
  })
})

describe('provePasskeyAccount', () => {
  const prfOutput = new Uint8Array(32).fill(7)

  it('proves the key derived from the passkey without sending the PRF output or the key', async () => {
    vi.mocked(getPrfAssertion).mockResolvedValue({
      prfOutput: prfOutput.buffer,
      credentialId: 'cred-1'
    })
    const seen = serveLink(() =>
      HttpResponse.json({ status: 'merge', mergeTicket: 'ticket-1' })
    )

    const result = await provePasskeyAccount(TOKEN)

    expect(result).toEqual({ status: 'merge', mergeTicket: 'ticket-1' })
    const secretHex = await derivePrfNsecHex(prfOutput)
    const { event } = seen[1].body
    expect(verifyEvent(event)).toBe(true)
    expect(event.pubkey).toBe(getPublicKeyFromPrivate(secretHex))

    // The server sees a signature, never key material.
    const prfHex = Buffer.from(prfOutput).toString('hex')
    const prfBase64 = Buffer.from(prfOutput).toString('base64')
    for (const request of seen) {
      expect(request.raw).not.toContain(secretHex)
      expect(request.raw).not.toContain(prfHex)
      expect(request.raw).not.toContain(prfBase64)
    }
  })

  it('contacts no server when the passkey prompt is cancelled', async () => {
    const seen = serveLink()
    const cancelled = new Error('The operation was cancelled')
    cancelled.name = 'NotAllowedError'
    vi.mocked(getPrfAssertion).mockRejectedValue(cancelled)

    await expect(provePasskeyAccount(TOKEN)).rejects.toBe(cancelled)

    expect(seen).toEqual([])
  })
})

describe('merge helpers', () => {
  function serveMerge(path: string, response: () => Response) {
    const seen: { auth?: string | null; body?: unknown } = {}
    server.use(
      http.post(path, async ({ request }) => {
        seen.auth = request.headers.get('authorization')
        seen.body = await request.json()
        return response()
      })
    )
    return seen
  }

  it('previews a merge by posting the ticket with the session token', async () => {
    const preview = { survivor: { pubkey: 'a' }, absorbed: { pubkey: 'b' } }
    const seen = serveMerge('/api/account/merge/preview', () =>
      HttpResponse.json(preview)
    )

    await expect(fetchMergePreview(TOKEN, 'ticket-1')).resolves.toEqual(preview)

    expect(seen).toEqual({
      auth: `Bearer ${TOKEN}`,
      body: { mergeTicket: 'ticket-1' }
    })
  })

  it('commits a merge without discarding the other key unless told to', async () => {
    const seen = serveMerge('/api/account/merge', () =>
      HttpResponse.json({ merged: true })
    )

    await commitMerge(TOKEN, 'ticket-1', 'main-pk')
    expect(seen.body).toEqual({
      mergeTicket: 'ticket-1',
      mainPubkey: 'main-pk'
    })

    await commitMerge(TOKEN, 'ticket-1', 'main-pk', {
      discardUnexportedKey: false
    })
    expect(seen.body).toEqual({
      mergeTicket: 'ticket-1',
      mainPubkey: 'main-pk'
    })
  })

  it('sends the explicit "lose the key" override only when the caller asks for it', async () => {
    const seen = serveMerge('/api/account/merge', () =>
      HttpResponse.json({ merged: true })
    )

    await commitMerge(TOKEN, 'ticket-1', 'main-pk', {
      discardUnexportedKey: true
    })

    expect(seen.body).toEqual({
      mergeTicket: 'ticket-1',
      mainPubkey: 'main-pk',
      discardUnexportedKey: true
    })
  })

  it('rejects a refused merge with the server message', async () => {
    serveMerge('/api/account/merge', () =>
      HttpResponse.json(
        { error: { message: 'Export the custodied key before merging' } },
        { status: 409 }
      )
    )

    await expect(commitMerge(TOKEN, 'ticket-1', 'main-pk')).rejects.toThrow(
      'Export the custodied key before merging'
    )
  })
})
