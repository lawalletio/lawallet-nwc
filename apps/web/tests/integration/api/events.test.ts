import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    jwt: { secret: 'test-secret-32-characters-long-xx' }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/jwt', () => ({
  verifyJwtToken: vi.fn()
}))

vi.mock('@/lib/nip98', () => ({
  validateNip98QueryToken: vi.fn()
}))

vi.mock('@/lib/auth/resolve-role', () => ({
  resolveRole: vi.fn()
}))

// Device tokens read `endpoint` for their apiUrl binding.
vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async () => ({ endpoint: 'https://app.test.com' }))
}))

// Device tokens are checked against the revocation table.
vi.mock('@/lib/auth/device-token', () => ({
  isDeviceTokenRevoked: vi.fn(async () => false)
}))

vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn(async () => ({ id: 'acct-1' }))
}))

const { addClientMock, removeClientMock } = vi.hoisted(() => ({
  addClientMock: vi.fn(),
  removeClientMock: vi.fn()
}))

vi.mock('@/lib/events/event-bus', async importOriginal => ({
  trySend: (await importOriginal<typeof import('@/lib/events/event-bus')>())
    .trySend,
  eventBus: {
    addClient: addClientMock,
    removeClient: removeClientMock
  }
}))

import { GET } from '@/app/api/events/route'
import { verifyJwtToken } from '@/lib/jwt'
import { validateNip98QueryToken } from '@/lib/nip98'
import { publicUrlNotConfigured } from '@/lib/public-url-utils'
import { resolveRole } from '@/lib/auth/resolve-role'
import { getConfig } from '@/lib/config'

function makeRequest(url: string): NextRequest {
  return new NextRequest(new URL(url, 'http://localhost:3000'))
}

beforeEach(() => {
  vi.clearAllMocks()
  // JWT roles are re-resolved from the DB, never read off the claim.
  vi.mocked(resolveRole).mockReset()
  vi.mocked(resolveRole).mockResolvedValue('USER' as any)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/events', () => {
  it('returns 401 when token query parameter is missing', async () => {
    const res = await GET(makeRequest('/api/events'))

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toContain('Missing token')
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('returns 503 when JWT is not configured', async () => {
    vi.mocked(getConfig).mockReturnValueOnce({
      maintenance: { enabled: false },
      jwt: { secret: '' }
    } as any)

    const res = await GET(makeRequest('/api/events?token=aa.bb.cc'))

    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error).toContain('JWT not configured')
  })

  it('returns 401 when JWT verification fails', async () => {
    vi.mocked(verifyJwtToken).mockImplementation(() => {
      throw new Error('bad token')
    })

    const res = await GET(makeRequest('/api/events?token=in.va.lid'))

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toContain('Invalid or expired')
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('opens SSE stream with correct headers and registers client for ADMIN', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: {
        userId: 'u1',
        pubkey: 'a'.repeat(64),
        role: 'ADMIN',
        iat: 0,
        exp: 9_999_999_999
      },
      header: {}
    } as any)
    vi.mocked(resolveRole).mockResolvedValue('ADMIN' as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/event-stream')
    expect(res.headers.get('Cache-Control')).toContain('no-cache')
    expect(res.headers.get('Connection')).toBe('keep-alive')
    expect(res.headers.get('X-Accel-Buffering')).toBe('no')

    // Client registered with the full ADMIN permission set
    expect(addClientMock).toHaveBeenCalledTimes(1)
    const client = addClientMock.mock.calls[0][0]
    expect(client.id).toBeTruthy()
    expect(client.userId).toBe('u1')
    expect(Array.isArray(client.permissions)).toBe(true)
    expect(client.permissions.length).toBeGreaterThan(0)

    // Drain first chunk — should be the `connected` event
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    const text = new TextDecoder().decode(value)
    expect(text).toMatch(/^event: connected\n/)
    expect(text).toContain('"clientId"')

    // Cancel the stream → client removed
    await reader.cancel()
    expect(removeClientMock).toHaveBeenCalledWith(client.id)
  })

  it('registers USER with empty permission set', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: {
        userId: 'u1',
        pubkey: 'a'.repeat(64),
        role: 'USER',
        iat: 0,
        exp: 9_999_999_999
      },
      header: {}
    } as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))
    expect(res.status).toBe(200)

    const client = addClientMock.mock.calls[0][0]
    expect(client.permissions).toEqual([])

    await res.body!.cancel()
  })

  it('falls back to empty permissions when role is invalid', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: {
        userId: 'u1',
        pubkey: 'a'.repeat(64),
        role: 'NOT_A_REAL_ROLE',
        iat: 0,
        exp: 9_999_999_999
      },
      header: {}
    } as any)
    vi.mocked(resolveRole).mockResolvedValue('NOT_A_REAL_ROLE' as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))
    expect(res.status).toBe(200)

    const client = addClientMock.mock.calls[0][0]
    expect(client.permissions).toEqual([])

    await res.body!.cancel()
  })
})

describe('GET /api/events — JWT trust rules', () => {
  it('takes the role from the database, not the JWT role claim', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: { userId: 'u1', pubkey: 'a'.repeat(64), role: 'ADMIN' },
      header: {}
    } as any)
    vi.mocked(resolveRole).mockResolvedValue('USER' as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))
    expect(res.status).toBe(200)

    expect(addClientMock.mock.calls[0][0].permissions).toEqual([])
    await res.body!.cancel()
  })

  it('answers 503 (not 401) when the role lookup for a JWT fails', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: { userId: 'u1', pubkey: 'a'.repeat(64), role: 'ADMIN' },
      header: {}
    } as any)
    vi.mocked(resolveRole).mockRejectedValue(new Error('db down'))

    const res = await GET(makeRequest('/api/events?token=va.li.d'))

    expect(res.status).toBe(503)
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('refuses a single-purpose token (merge ticket) as a stream credential', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: {
        userId: 'u1',
        pubkey: 'a'.repeat(64),
        kind: 'merge-ticket',
        absorbedId: 'u2'
      },
      header: {}
    } as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))

    expect(res.status).toBe(401)
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('gives a device token exactly its delegated scopes, never the role map', async () => {
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: {
        userId: 'a'.repeat(64),
        pubkey: 'a'.repeat(64),
        role: 'ADMIN',
        kind: 'device',
        apiUrl: 'https://app.test.com',
        jti: 'jti-1',
        issuer: 'a'.repeat(64),
        scopes: ['cards:read']
      },
      header: {}
    } as any)
    vi.mocked(resolveRole).mockResolvedValue('ADMIN' as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))
    expect(res.status).toBe(200)

    expect(addClientMock.mock.calls[0][0].permissions).toEqual(['cards:read'])
    await res.body!.cancel()
  })
})

describe('GET /api/events stream lifetime', () => {
  it('recycles the stream before maxDuration with a `recycle` event', async () => {
    vi.useFakeTimers()
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: { userId: 'u1', pubkey: 'a'.repeat(64), role: 'USER' },
      header: {}
    } as any)

    const res = await GET(makeRequest('/api/events?token=va.li.d'))
    const reader = res.body!.getReader()
    await reader.read() // connected

    await vi.advanceTimersByTimeAsync(290_000)
    const chunks: string[] = []
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(new TextDecoder().decode(value))
    }
    expect(chunks.join('')).toContain('event: recycle\n')
    expect(removeClientMock).toHaveBeenCalled()
  })

  it('drops the client when a heartbeat can no longer be sent', async () => {
    vi.useFakeTimers()
    vi.mocked(verifyJwtToken).mockReturnValue({
      payload: { userId: 'u1', pubkey: 'a'.repeat(64), role: 'USER' },
      header: {}
    } as any)

    await GET(makeRequest('/api/events?token=va.li.d'))
    const client = addClientMock.mock.calls.at(-1)![0]
    // The bus closes a stalled client's stream; the next heartbeat notices.
    client.controller.close()
    removeClientMock.mockClear()

    await vi.advanceTimersByTimeAsync(30_000)

    expect(removeClientMock).toHaveBeenCalledWith(client.id)
  })
})

describe('GET /api/events with a NIP-98 query token', () => {
  // Anything without the JWT's two dots routes to the NIP-98 branch.
  const nip98Token = 'bm90LWEtand0'

  it('opens the stream for a valid signed event, resolving role from the DB', async () => {
    vi.mocked(validateNip98QueryToken).mockResolvedValue({
      pubkey: 'b'.repeat(64),
      event: {} as any
    })
    vi.mocked(resolveRole).mockResolvedValue('ADMIN' as any)

    const res = await GET(makeRequest(`/api/events?token=${nip98Token}`))

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/event-stream')
    expect(validateNip98QueryToken).toHaveBeenCalledWith(
      expect.anything(),
      nip98Token
    )
    expect(resolveRole).toHaveBeenCalledWith('b'.repeat(64))
    expect(verifyJwtToken).not.toHaveBeenCalled()

    const client = addClientMock.mock.calls[0][0]
    expect(client.permissions.length).toBeGreaterThan(0)
    expect(client.userId).toBe('acct-1')

    await res.body!.cancel()
  })

  it('registers USER pubkeys with an empty permission set', async () => {
    vi.mocked(validateNip98QueryToken).mockResolvedValue({
      pubkey: 'c'.repeat(64),
      event: {} as any
    })
    vi.mocked(resolveRole).mockResolvedValue('USER' as any)

    const res = await GET(makeRequest(`/api/events?token=${nip98Token}`))
    expect(res.status).toBe(200)

    const client = addClientMock.mock.calls[0][0]
    expect(client.permissions).toEqual([])

    await res.body!.cancel()
  })

  it('answers 503 with the reason when the instance has no public address', async () => {
    vi.mocked(validateNip98QueryToken).mockRejectedValue(
      publicUrlNotConfigured()
    )

    const res = await GET(makeRequest(`/api/events?token=${nip98Token}`))

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
    expect((await res.json()).error).toContain('no public address configured')
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('returns 401 when the event fails validation', async () => {
    vi.mocked(validateNip98QueryToken).mockRejectedValue(
      new Error('Event validation failed')
    )

    const res = await GET(makeRequest(`/api/events?token=${nip98Token}`))

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toContain('Invalid or expired')
    expect(addClientMock).not.toHaveBeenCalled()
  })

  it('returns 503 when role resolution is unavailable', async () => {
    vi.mocked(validateNip98QueryToken).mockResolvedValue({
      pubkey: 'd'.repeat(64),
      event: {} as any
    })
    vi.mocked(resolveRole).mockRejectedValue(new Error('db down'))

    const res = await GET(makeRequest(`/api/events?token=${nip98Token}`))

    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error).toContain('Role resolution')
    expect(addClientMock).not.toHaveBeenCalled()
  })
})
