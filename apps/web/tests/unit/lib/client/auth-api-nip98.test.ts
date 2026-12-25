import { describe, it, expect, vi } from 'vitest'
import { http, HttpResponse, delay } from 'msw'
import { NSecSigner } from '@nostrify/nostrify'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { server } from '@/tests/mocks/server'
import {
  checkRootStatus,
  claimRootRole,
  exchangeNip98ForJwt,
  validateJwt
} from '@/lib/client/auth-api'

const secretKey = generateSecretKey()
const pubkey = getPublicKey(secretKey)
const signer = new NSecSigner(secretKey)

type Nip98Event = Parameters<typeof verifyEvent>[0]

/** The NIP-98 event carried by an `Authorization: Nostr <base64>` header. */
function decodeNip98(header: string | null): Nip98Event {
  expect(header).toMatch(/^Nostr /)
  return JSON.parse(atob(header!.slice('Nostr '.length)))
}

const tag = (event: Nip98Event, name: string) =>
  event.tags.find(t => t[0] === name)?.[1]

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  )
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

/** A signer whose user refuses every prompt. */
const refusingSigner = {
  getPublicKey: async () => pubkey,
  signEvent: vi.fn(async () => {
    throw new Error('User rejected the request')
  })
} as unknown as NSecSigner

describe('exchangeNip98ForJwt', () => {
  it('POSTs /api/jwt with a NIP-98 event signed for that exact URL, method and body', async () => {
    let auth: string | null = null
    let contentType: string | null = null
    let rawBody = ''
    server.use(
      http.post('/api/jwt', async ({ request }) => {
        auth = request.headers.get('authorization')
        contentType = request.headers.get('content-type')
        rawBody = await request.text()
        return HttpResponse.json({
          token: 'jwt-1',
          expiresIn: '1h',
          type: 'Bearer'
        })
      })
    )

    const result = await exchangeNip98ForJwt(signer, '1h')

    expect(result).toEqual({ token: 'jwt-1', expiresIn: '1h', type: 'Bearer' })
    expect(contentType).toBe('application/json')
    expect(JSON.parse(rawBody)).toEqual({ expiresIn: '1h' })

    const event = decodeNip98(auth)
    expect(verifyEvent(event)).toBe(true)
    expect(event.pubkey).toBe(pubkey)
    expect(event.kind).toBe(27235)
    expect(tag(event, 'u')).toBe(`${window.location.origin}/api/jwt`)
    expect(tag(event, 'method')).toBe('POST')
    // The signature covers the body that was actually sent.
    expect(tag(event, 'payload')).toBe(await sha256Hex(rawBody))
  })

  it('asks for a 24h session when no lifetime is given', async () => {
    let body: unknown
    server.use(
      http.post('/api/jwt', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ token: 't', expiresIn: '24h' })
      })
    )

    await exchangeNip98ForJwt(signer)

    expect(body).toEqual({ expiresIn: '24h' })
  })

  it('rejects with the message from the server body when the login is refused', async () => {
    server.use(
      http.post('/api/jwt', () =>
        HttpResponse.json(
          { error: { message: 'Maintenance mode is enabled' } },
          { status: 503 }
        )
      )
    )

    await expect(exchangeNip98ForJwt(signer)).rejects.toThrow(
      'Maintenance mode is enabled'
    )
  })

  it('names the status when the refusal carries no message', async () => {
    server.use(
      http.post('/api/jwt', () => HttpResponse.json({}, { status: 429 }))
    )

    await expect(exchangeNip98ForJwt(signer)).rejects.toThrow(
      'Authentication failed (429)'
    )
  })

  it('falls back to a generic message when the error body is not JSON', async () => {
    server.use(
      http.post('/api/jwt', () => new HttpResponse('<html>', { status: 502 }))
    )

    await expect(exchangeNip98ForJwt(signer)).rejects.toThrow(
      'Authentication failed'
    )
  })

  it('sends nothing to the server when the signer refuses to sign', async () => {
    const reached = vi.fn()
    server.use(
      http.post('/api/jwt', () => {
        reached()
        return HttpResponse.json({ token: 't' })
      })
    )

    await expect(exchangeNip98ForJwt(refusingSigner)).rejects.toThrow(
      'User rejected the request'
    )
    expect(reached).not.toHaveBeenCalled()
  })

  it('lets a network failure through as-is, not as an authentication refusal', async () => {
    server.use(http.post('/api/jwt', () => HttpResponse.error()))

    const err = await exchangeNip98ForJwt(signer).catch(e => e)

    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toMatch(/Authentication failed/)
  })
})

describe('validateJwt', () => {
  it('presents the token as a Bearer credential on GET /api/jwt', async () => {
    let auth: string | null = null
    server.use(
      http.get('/api/jwt', ({ request }) => {
        auth = request.headers.get('authorization')
        return HttpResponse.json({ valid: true, pubkey })
      })
    )

    await expect(validateJwt('stored-jwt')).resolves.toMatchObject({
      valid: true,
      pubkey
    })
    expect(auth).toBe('Bearer stored-jwt')
  })

  it('reports a timeout distinctly from a rejected token when the server never answers', async () => {
    server.use(
      http.get('/api/jwt', async () => {
        await delay('infinite')
        return HttpResponse.json({})
      })
    )

    const err = await validateJwt('stored-jwt', { timeoutMs: 20 }).catch(e => e)

    expect(err.message).toBe('JWT validation timed out')
    // No status: callers must not treat an outage as "token rejected".
    expect(err.status).toBeUndefined()
  })
})

describe.each([
  {
    name: 'checkRootStatus',
    call: checkRootStatus,
    method: 'GET',
    ok: { isRoot: false, hasRoot: false, canAssignRoot: true },
    fallback: 'Failed to check root status'
  },
  {
    name: 'claimRootRole',
    call: claimRootRole,
    method: 'POST',
    ok: { message: 'Root role assigned', pubkey },
    fallback: 'Failed to claim root role'
  }
])('$name', ({ call, method, ok, fallback }) => {
  const route = (resolver: Parameters<typeof http.get>[1]) =>
    method === 'GET'
      ? http.get('/api/admin/assign', resolver)
      : http.post('/api/admin/assign', resolver)

  it(`authenticates ${method} /api/admin/assign with NIP-98, never a JWT`, async () => {
    let auth: string | null = null
    server.use(
      route(({ request }) => {
        auth = request.headers.get('authorization')
        return HttpResponse.json(ok)
      })
    )

    await expect(call(signer)).resolves.toEqual(ok)

    const event = decodeNip98(auth)
    expect(verifyEvent(event)).toBe(true)
    expect(event.pubkey).toBe(pubkey)
    expect(tag(event, 'u')).toBe(`${window.location.origin}/api/admin/assign`)
    expect(tag(event, 'method')).toBe(method)
  })

  it('rejects with the message from the server body', async () => {
    server.use(
      route(() =>
        HttpResponse.json(
          { error: { message: 'Root role has already been assigned' } },
          { status: 409 }
        )
      )
    )

    await expect(call(signer)).rejects.toThrow(
      'Root role has already been assigned'
    )
  })

  it('falls back to its own message when the error body is unreadable or empty', async () => {
    server.use(route(() => new HttpResponse('boom', { status: 500 })))
    await expect(call(signer)).rejects.toThrow(fallback)

    server.use(route(() => HttpResponse.json({}, { status: 500 })))
    await expect(call(signer)).rejects.toThrow(fallback)
  })

  it('sends nothing when the signer refuses to sign', async () => {
    const reached = vi.fn()
    server.use(
      route(() => {
        reached()
        return HttpResponse.json(ok)
      })
    )

    await expect(call(refusingSigner)).rejects.toThrow(
      'User rejected the request'
    )
    expect(reached).not.toHaveBeenCalled()
  })
})
