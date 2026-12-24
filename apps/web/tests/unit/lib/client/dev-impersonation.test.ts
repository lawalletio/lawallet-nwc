import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

vi.mock('@/lib/client/cache/session-cache', () => ({
  clearSessionCaches: vi.fn(async () => {})
}))

import { clearSessionCaches } from '@/lib/client/cache/session-cache'
import {
  isDevEnv,
  isImpersonating,
  startImpersonation,
  stopImpersonation
} from '@/lib/client/dev-impersonation'

const JWT = 'lawallet-jwt'
const METHOD = 'lawallet-login-method'
const SECRET = 'lawallet-signer-secret'
const RETURN = 'lawallet-impersonator-return'

const TARGET = 'b'.repeat(64)

/** Everything in localStorage, to compare before/after. */
const snapshot = () => ({ ...localStorage })

function seedAdminSession() {
  localStorage.setItem(JWT, 'admin-jwt')
  localStorage.setItem(METHOD, 'nsec')
  localStorage.setItem(SECRET, 'admin-secret')
}

function serveImpersonate(response: () => Response) {
  const seen: { auth: string | null; body: unknown }[] = []
  server.use(
    http.post('/api/dev/impersonate', async ({ request }) => {
      seen.push({
        auth: request.headers.get('authorization'),
        body: await request.json()
      })
      return response()
    })
  )
  return seen
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(clearSessionCaches).mockClear()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isDevEnv', () => {
  it('is true only in development', () => {
    vi.stubEnv('NODE_ENV', 'development')
    expect(isDevEnv()).toBe(true)

    vi.stubEnv('NODE_ENV', 'production')
    expect(isDevEnv()).toBe(false)

    vi.stubEnv('NODE_ENV', 'test')
    expect(isDevEnv()).toBe(false)
  })
})

describe('startImpersonation', () => {
  it('refuses without an admin session and contacts no server', async () => {
    const seen = serveImpersonate(() => HttpResponse.json({ token: 'x' }))

    await expect(startImpersonation(TARGET)).rejects.toThrow(
      'An admin session is required to impersonate'
    )

    expect(seen).toEqual([])
    expect(snapshot()).toEqual({})
    expect(isImpersonating()).toBe(false)
  })

  it('asks the dev endpoint for a session for the target pubkey with the admin token', async () => {
    seedAdminSession()
    const seen = serveImpersonate(() =>
      HttpResponse.json({ token: 'impersonated-jwt' })
    )

    await startImpersonation(TARGET)

    expect(seen).toEqual([
      { auth: 'Bearer admin-jwt', body: { pubkey: TARGET } }
    ])
  })

  it('swaps in a pure-JWT session, drops the admin signer secret and stashes the admin session', async () => {
    seedAdminSession()
    serveImpersonate(() => HttpResponse.json({ token: 'impersonated-jwt' }))

    await startImpersonation(TARGET)

    expect(localStorage.getItem(JWT)).toBe('impersonated-jwt')
    expect(localStorage.getItem(METHOD)).toBeNull()
    expect(localStorage.getItem(SECRET)).toBeNull()
    expect(JSON.parse(localStorage.getItem(RETURN)!)).toEqual({
      jwt: 'admin-jwt',
      method: 'nsec',
      secret: 'admin-secret'
    })
    // The stash is the only extra key: the secret is copied nowhere else.
    expect(Object.keys(snapshot()).sort()).toEqual([JWT, RETURN].sort())
    expect(isImpersonating()).toBe(true)
    // The admin's cached account data must not render under the new identity.
    expect(clearSessionCaches).toHaveBeenCalledOnce()
  })

  it.each([404, 403, 500])(
    'leaves the admin session untouched when the server answers %i',
    async status => {
      seedAdminSession()
      const before = snapshot()
      serveImpersonate(() => HttpResponse.json({}, { status }))

      await expect(startImpersonation(TARGET)).rejects.toThrow(
        `impersonate failed (${status})`
      )

      expect(snapshot()).toEqual(before)
      expect(isImpersonating()).toBe(false)
      expect(clearSessionCaches).not.toHaveBeenCalled()
    }
  )

  it('leaves the admin session untouched when the network fails', async () => {
    seedAdminSession()
    const before = snapshot()
    serveImpersonate(() => HttpResponse.error())

    await expect(startImpersonation(TARGET)).rejects.toThrow()

    expect(snapshot()).toEqual(before)
    expect(clearSessionCaches).not.toHaveBeenCalled()
  })

  it('keeps the real admin session stashed across chained impersonations', async () => {
    seedAdminSession()
    let n = 0
    const seen = serveImpersonate(() =>
      HttpResponse.json({ token: `impersonated-${++n}` })
    )

    await startImpersonation(TARGET)
    await startImpersonation('c'.repeat(64))

    expect(seen[1].auth).toBe('Bearer impersonated-1')
    expect(localStorage.getItem(JWT)).toBe('impersonated-2')
    expect(JSON.parse(localStorage.getItem(RETURN)!)).toEqual({
      jwt: 'admin-jwt',
      method: 'nsec',
      secret: 'admin-secret'
    })
  })

  // Correct: outside development nothing is sent at all (the module says it
  // is a no-op there). Today the admin JWT is still POSTed to the dev route.
  it.fails('sends nothing outside development', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    seedAdminSession()
    const seen = serveImpersonate(() => HttpResponse.json({}, { status: 404 }))

    await startImpersonation(TARGET).catch(() => {})

    expect(seen).toEqual([])
  })
})

describe('stopImpersonation', () => {
  it('does nothing when no impersonation is active', async () => {
    seedAdminSession()
    const before = snapshot()

    await stopImpersonation()

    expect(snapshot()).toEqual(before)
    expect(clearSessionCaches).not.toHaveBeenCalled()
  })

  it('restores the stashed admin session exactly and forgets the stash', async () => {
    seedAdminSession()
    const before = snapshot()
    serveImpersonate(() => HttpResponse.json({ token: 'impersonated-jwt' }))
    await startImpersonation(TARGET)
    vi.mocked(clearSessionCaches).mockClear()

    await stopImpersonation()

    expect(snapshot()).toEqual(before)
    expect(isImpersonating()).toBe(false)
    expect(clearSessionCaches).toHaveBeenCalledOnce()
  })

  it('does not invent a signer for an admin session that had none', async () => {
    localStorage.setItem(JWT, 'impersonated-jwt')
    localStorage.setItem(
      RETURN,
      JSON.stringify({ jwt: 'admin-jwt', method: null, secret: null })
    )

    await stopImpersonation()

    expect(snapshot()).toEqual({ [JWT]: 'admin-jwt' })
  })

  it('signs out of the impersonated session when the stash is unreadable', async () => {
    localStorage.setItem(JWT, 'impersonated-jwt')
    localStorage.setItem(RETURN, '{not json')

    await stopImpersonation()

    expect(snapshot()).toEqual({})
    expect(clearSessionCaches).toHaveBeenCalledOnce()
  })
})
