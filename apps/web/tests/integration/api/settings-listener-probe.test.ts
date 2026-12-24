import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { AuthorizationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxJsonSize: 1024 }
  }))
}))

const noopLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn()
}))

vi.mock('@/lib/logger', () => ({
  logger: noopLogger,
  createLogger: vi.fn(() => noopLogger),
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

const listenerState = vi.hoisted(() => ({
  url: null as string | null,
  secret: null as string | null
}))

vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: async () => ({
    enabled: !!listenerState.secret,
    url: listenerState.url,
    secret: listenerState.secret,
    requestTimeoutMs: 10000,
    urlSource: 'none',
    secretSource: listenerState.secret ? 'env' : 'none',
    enabledSource: 'none'
  })
}))

import { POST } from '@/app/api/settings/listener-probe/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'

const SECRET = 'probe-shared-secret-0123456789abcdef!!!!'

const validStatus = {
  startedAt: new Date().toISOString(),
  uptimeSeconds: 300,
  relays: [{ url: 'wss://relay.test', connected: true, walletCount: 3 }],
  connections: [],
  counters: {
    eventsReceived: 1,
    eventsDuplicate: 0,
    webhooksDelivered: 1,
    webhooksFailed: 0,
    nwcRequests: 0,
    nwcRequestErrors: 0
  },
  recentEvents: []
}

const probeRequest = (body: unknown) =>
  createNextRequest('/api/settings/listener-probe', { method: 'POST', body })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(authenticateWithPermission).mockReset()
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: 'a'.repeat(64)
  } as never)
  listenerState.url = null
  listenerState.secret = null
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST /api/settings/listener-probe', () => {
  it('requires settings write permission', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('nope')
    )
    const res = await POST(
      probeRequest({ url: 'http://listener.test:4100', secret: SECRET })
    )
    expect(res.status).toBe(403)
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_WRITE
    )
  })

  it('answers 413 to a body over the JSON limit, before authenticating', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const res = await POST(
      probeRequest({
        url: 'http://listener.test:4100',
        secret: SECRET,
        padding: 'x'.repeat(2048)
      })
    )
    expect(res.status).toBe(413)
    expect(authenticateSettingsWriteRequest).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a malformed URL', async () => {
    const res = await POST(probeRequest({ url: 'not a url', secret: SECRET }))
    expect(res.status).toBe(400)
  })

  it('reports ok with uptime/connections/relays on a valid status', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(validStatus))
    vi.stubGlobal('fetch', fetchMock)

    const body = (await assertResponse(
      await POST(
        probeRequest({ url: 'http://listener.test:4100', secret: SECRET })
      ),
      200
    )) as { ok: boolean; uptimeSeconds: number; relays: number }

    expect(body).toEqual({
      ok: true,
      uptimeSeconds: 300,
      connections: 0,
      relays: 1
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('http://listener.test:4100/status')
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SECRET}`
    )
  })

  it('reports unauthorized distinctly when the listener answers 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }))
    )
    const body = (await assertResponse(
      await POST(
        probeRequest({ url: 'http://listener.test:4100', secret: SECRET })
      ),
      200
    )) as { ok: boolean; code: string }
    expect(body.ok).toBe(false)
    expect(body.code).toBe('unauthorized')
  })

  it('reports unreachable on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    const body = (await assertResponse(
      await POST(
        probeRequest({ url: 'http://listener.test:4100', secret: SECRET })
      ),
      200
    )) as { ok: boolean; code: string }
    expect(body.code).toBe('unreachable')
  })

  it('reports invalid_response when the URL answers with a non-status payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ hello: 'world' }))
    )
    const body = (await assertResponse(
      await POST(
        probeRequest({ url: 'http://listener.test:4100', secret: SECRET })
      ),
      200
    )) as { ok: boolean; code: string }
    expect(body.code).toBe('invalid_response')
  })

  it('falls back to the stored/env secret for the configured listener URL', async () => {
    listenerState.url = 'http://listener.test:4100/'
    listenerState.secret = SECRET
    const fetchMock = vi.fn().mockResolvedValue(Response.json(validStatus))
    vi.stubGlobal('fetch', fetchMock)

    await assertResponse(
      await POST(probeRequest({ url: 'http://listener.test:4100' })),
      200
    )
    const [, init] = fetchMock.mock.calls[0]
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SECRET}`
    )
  })

  it('reports no_secret when neither a posted nor a resolved secret exists', async () => {
    const body = (await assertResponse(
      await POST(probeRequest({ url: 'http://listener.test:4100' })),
      200
    )) as { ok: boolean; code: string }
    expect(body.code).toBe('no_secret')
  })
  it.each([
    ['another host', 'http://attacker.test:4100'],
    ['another port', 'http://listener.test:9999'],
    ['another scheme', 'https://listener.test:4100']
  ])('never sends the stored secret to %s', async (_label, url) => {
    listenerState.url = 'http://listener.test:4100'
    listenerState.secret = SECRET
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const body = (await assertResponse(
      await POST(probeRequest({ url })),
      200
    )) as { ok: boolean; code: string }

    expect(body).toMatchObject({ ok: false, code: 'no_secret' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never sends the stored secret when no listener URL is configured', async () => {
    listenerState.secret = SECRET
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const body = (await assertResponse(
      await POST(probeRequest({ url: 'http://listener.test:4100' })),
      200
    )) as { code: string }

    expect(body.code).toBe('no_secret')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never sends the stored secret when the configured URL is unparseable', async () => {
    listenerState.url = 'not a url'
    listenerState.secret = SECRET
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const body = (await assertResponse(
      await POST(probeRequest({ url: 'http://listener.test:4100' })),
      200
    )) as { code: string }

    expect(body.code).toBe('no_secret')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still probes any URL with a secret the caller typed', async () => {
    listenerState.url = 'http://listener.test:4100'
    listenerState.secret = SECRET
    const typed = 'typed-secret-0123456789abcdef-0123456789'
    const fetchMock = vi.fn().mockResolvedValue(Response.json(validStatus))
    vi.stubGlobal('fetch', fetchMock)

    await assertResponse(
      await POST(
        probeRequest({ url: 'http://candidate.test:4100', secret: typed })
      ),
      200
    )
    const [, init] = fetchMock.mock.calls[0]
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${typed}`
    )
  })
})
