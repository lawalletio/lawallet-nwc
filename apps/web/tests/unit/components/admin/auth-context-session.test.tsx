import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'
import { respond, respondError } from '@/tests/helpers/client-hooks'

// Same seams as auth-context-passkey.test.tsx, minus two: the API client and
// the signer unlock dialog are the real ones here (MSW plays the server).
const mocks = vi.hoisted(() => ({
  validateJwt: vi.fn(),
  exchangeNip98ForJwt: vi.fn(),
  createNsecSigner: vi.fn(),
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(),
  hasBrowserExtension: vi.fn(() => false),
  clearSessionCaches: vi.fn(() => Promise.resolve()),
  waitForSessionCacheCleanup: vi.fn(() => Promise.resolve()),
  closeAllNwcClients: vi.fn()
}))

vi.mock('@/lib/client/auth-api', () => ({
  validateJwt: mocks.validateJwt,
  exchangeNip98ForJwt: mocks.exchangeNip98ForJwt
}))
vi.mock('@/lib/client/nostr-signer', () => ({
  createNsecSigner: mocks.createNsecSigner,
  createBrowserSigner: mocks.createBrowserSigner,
  createBunkerSigner: mocks.createBunkerSigner,
  createNostrConnectSigner: vi.fn(),
  hasBrowserExtension: mocks.hasBrowserExtension
}))
vi.mock('@/lib/client/cache/session-cache', () => ({
  clearSessionCaches: mocks.clearSessionCaches,
  waitForSessionCacheCleanup: mocks.waitForSessionCacheCleanup
}))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  closeAllNwcClients: mocks.closeAllNwcClients
}))

import {
  AuthProvider,
  useAuth,
  type AuthContextValue
} from '@/components/admin/auth-context'
import { ApiClientError } from '@/lib/client/api-client'
import { readJwtPayload } from '@/lib/client/jwt-expiry'
import { Permission, Role } from '@/lib/auth/permissions'
import en from '@/lib/client/i18n/en'

const JWT_KEY = 'lawallet-jwt'
const METHOD_KEY = 'lawallet-login-method'
const SECRET_KEY = 'lawallet-signer-secret'
const RETURN_KEY = 'lawallet-impersonator-return'

const PUBKEY = 'f'.repeat(64)
const OTHER_PUBKEY = 'e'.repeat(64)
const NSEC = 'a'.repeat(64)
const MINUTE = 60 * 1000

const SIGNER = { getPublicKey: vi.fn(), signEvent: vi.fn() } as NostrSigner
const OTHER_SIGNER = {
  getPublicKey: vi.fn(),
  signEvent: vi.fn()
} as NostrSigner

/** A session JWT carrying the claims POST /api/jwt bakes in. */
function sessionJwt(
  expSecondsFromNow = 24 * 60 * 60,
  claims: Record<string, unknown> = {}
): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  return [
    encode({ alg: 'HS256', typ: 'JWT' }),
    encode({
      pubkey: PUBKEY,
      role: Role.USER,
      permissions: [],
      iat: now,
      exp: now + expSecondsFromNow,
      // Keeps two tokens minted in the same second apart.
      jti: Math.random().toString(36).slice(2),
      ...claims
    }),
    'sig'
  ].join('.')
}

/** What GET /api/jwt answers for a token the server accepts. */
async function accepted(token: string) {
  const claims = readJwtPayload(token) ?? {}
  return {
    valid: true,
    pubkey: (claims.pubkey as string) ?? PUBKEY,
    role: (claims.role as Role) ?? Role.USER,
    permissions: (claims.permissions as Permission[]) ?? [],
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(
      typeof claims.exp === 'number'
        ? claims.exp * 1000
        : Date.now() + 24 * 60 * MINUTE
    ).toISOString()
  }
}

/** What validateJwt throws when GET /api/jwt answers with `status`. */
function rejected(status: number) {
  return Object.assign(new Error('Invalid or expired token'), { status })
}

/** Every browser store that holds `token`, to prove where it is kept. */
function placesHolding(token: string): string[] {
  const places: string[] = []
  for (const [name, store] of [
    ['localStorage', localStorage],
    ['sessionStorage', sessionStorage]
  ] as const) {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)!
      if (store.getItem(key)?.includes(token)) places.push(`${name}:${key}`)
    }
  }
  if (document.cookie.includes(token)) places.push('cookie')
  return places
}

const held: { ctx: AuthContextValue | null } = { ctx: null }

function Capture() {
  const value = useAuth()
  held.ctx = value
  return (
    <>
      <span data-testid="status">{value.status}</span>
      <span data-testid="signer">{value.signer ? 'yes' : 'no'}</span>
    </>
  )
}

function renderProvider() {
  return render(
    <AuthProvider>
      <Capture />
    </AuthProvider>
  )
}

function status() {
  return screen.getByTestId('status').textContent
}

async function renderSignedOut() {
  const view = renderProvider()
  await waitFor(() => expect(status()).toBe('unauthenticated'))
  return view
}

/** Mounts over a stored session the server accepts. */
async function renderSignedIn(
  token = sessionJwt(),
  stored: Record<string, string> = {}
) {
  localStorage.setItem(JWT_KEY, token)
  for (const [key, value] of Object.entries(stored)) {
    localStorage.setItem(key, value)
  }
  const view = renderProvider()
  await waitFor(() => expect(mocks.validateJwt).toHaveBeenCalledWith(token))
  await waitFor(() => expect(status()).toBe('authenticated'))
  return { token, ...view }
}

async function loginWith(token: string) {
  mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token })
  await act(async () => {
    await held.ctx!.login(SIGNER, 'nsec', { secret: NSEC })
  })
}

async function flush(ms = 10) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

/** Fakes the clock (not microtasks) for the tests that wait on the refresh timer. */
function fakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  held.ctx = null
  mocks.validateJwt.mockReset()
  mocks.validateJwt.mockImplementation(accepted)
  mocks.exchangeNip98ForJwt.mockReset()
  mocks.exchangeNip98ForJwt.mockImplementation(async () => ({
    token: sessionJwt()
  }))
  mocks.createNsecSigner.mockReset()
  mocks.createNsecSigner.mockReturnValue(SIGNER)
  mocks.createBrowserSigner.mockReset()
  mocks.createBunkerSigner.mockReset()
  mocks.hasBrowserExtension.mockReturnValue(false)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AuthProvider token expiry and refresh', () => {
  it('re-mints the token five minutes before it expires, and not earlier', async () => {
    fakeClock()
    renderProvider()
    await advance(0)
    await loginWith(sessionJwt(10 * 60))
    const refreshed = sessionJwt(24 * 60 * 60)
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: refreshed })

    await advance(4 * MINUTE)
    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledTimes(1)

    await advance(MINUTE + 1000)

    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledTimes(2)
    expect(mocks.exchangeNip98ForJwt).toHaveBeenLastCalledWith(SIGNER)
    expect(status()).toBe('authenticated')
    expect(held.ctx!.jwt).toBe(refreshed)
    expect(localStorage.getItem(JWT_KEY)).toBe(refreshed)
  })

  it('keeps the session while a failing refresh still has a valid token, then signs out once it expires', async () => {
    fakeClock()
    renderProvider()
    await advance(0)
    const token = sessionJwt(10 * 60)
    await loginWith(token)
    mocks.exchangeNip98ForJwt.mockRejectedValue(new Error('relay unreachable'))

    // Inside the refresh window: the refresh was tried and failed, the token
    // is still good for a few minutes.
    await advance(6 * MINUTE)
    expect(mocks.exchangeNip98ForJwt.mock.calls.length).toBeGreaterThan(1)
    expect(status()).toBe('authenticated')
    expect(localStorage.getItem(JWT_KEY)).toBe(token)

    // Past expiry with no refresh: signed out, the dead token is gone.
    await advance(5 * MINUTE)
    expect(status()).toBe('unauthenticated')
    expect(held.ctx!.jwt).toBeNull()
    expect(held.ctx!.pubkey).toBeNull()
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    // The key stays so the next load can sign back in without a prompt.
    expect(localStorage.getItem(METHOD_KEY)).toBe('nsec')
    expect(localStorage.getItem(SECRET_KEY)).toBe(NSEC)
  })

  it('stops refreshing once the provider is gone', async () => {
    fakeClock()
    const { unmount } = renderProvider()
    await advance(0)
    await loginWith(sessionJwt(10 * 60))

    unmount()
    await advance(20 * MINUTE)

    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledTimes(1)
  })

  it('signs out and clears the stored token when an expired token cannot be refreshed', async () => {
    const expired = sessionJwt(-60)
    localStorage.setItem(JWT_KEY, expired)
    localStorage.setItem(METHOD_KEY, 'nsec')
    localStorage.setItem(SECRET_KEY, NSEC)
    mocks.exchangeNip98ForJwt.mockRejectedValue(new Error('rate limited'))

    renderProvider()

    await waitFor(() => expect(status()).toBe('unauthenticated'))
    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledWith(SIGNER)
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    expect(held.ctx!.jwt).toBeNull()
    expect(screen.getByTestId('signer')).toHaveTextContent('no')
    // An expired token is never sent to the server for validation.
    expect(mocks.validateJwt).not.toHaveBeenCalled()
    expect(localStorage.getItem(SECRET_KEY)).toBe(NSEC)
  })

  it('signs out and clears an expired token that has no signer to refresh it', async () => {
    localStorage.setItem(JWT_KEY, sessionJwt(-60))

    renderProvider()

    await waitFor(() => expect(status()).toBe('unauthenticated'))
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    expect(mocks.exchangeNip98ForJwt).not.toHaveBeenCalled()
  })

  it('stays signed in on a token in its last minutes when the refresh fails', async () => {
    const token = sessionJwt(120)
    mocks.exchangeNip98ForJwt.mockRejectedValue(new Error('relay unreachable'))

    await renderSignedIn(token, { [METHOD_KEY]: 'nsec', [SECRET_KEY]: NSEC })

    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledWith(SIGNER)
    expect(held.ctx!.jwt).toBe(token)
    expect(localStorage.getItem(JWT_KEY)).toBe(token)
  })
})

describe('AuthProvider refreshSession', () => {
  it('swaps in a re-minted token and the identity it carries', async () => {
    await renderSignedOut()
    await loginWith(sessionJwt())
    expect(held.ctx!.role).toBe(Role.USER)
    const promoted = sessionJwt(24 * 60 * 60, {
      pubkey: OTHER_PUBKEY,
      role: Role.ADMIN,
      permissions: [Permission.SETTINGS_WRITE]
    })
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: promoted })

    let refreshed = false
    await act(async () => {
      refreshed = await held.ctx!.refreshSession()
    })

    expect(refreshed).toBe(true)
    expect(held.ctx!.jwt).toBe(promoted)
    expect(held.ctx!.pubkey).toBe(OTHER_PUBKEY)
    expect(held.ctx!.role).toBe(Role.ADMIN)
    expect(held.ctx!.permissions).toEqual([Permission.SETTINGS_WRITE])
    expect(held.ctx!.isAuthorized(Permission.SETTINGS_WRITE)).toBe(true)
    expect(localStorage.getItem(JWT_KEY)).toBe(promoted)
    // Still the same login: the signer and its method are untouched.
    expect(held.ctx!.signer).toBe(SIGNER)
    expect(held.ctx!.loginMethod).toBe('nsec')
  })

  it('reports that a session without a signer cannot be re-minted, and keeps its token', async () => {
    const { token } = await renderSignedIn()

    let refreshed = true
    await act(async () => {
      refreshed = await held.ctx!.refreshSession()
    })

    expect(refreshed).toBe(false)
    expect(mocks.exchangeNip98ForJwt).not.toHaveBeenCalled()
    expect(held.ctx!.jwt).toBe(token)
    expect(localStorage.getItem(JWT_KEY)).toBe(token)
    expect(status()).toBe('authenticated')
  })

  it('re-mints with a signer the caller just unlocked', async () => {
    await renderSignedIn()
    const reminted = sessionJwt()
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: reminted })

    let refreshed = false
    await act(async () => {
      refreshed = await held.ctx!.refreshSession(OTHER_SIGNER)
    })

    expect(refreshed).toBe(true)
    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledWith(OTHER_SIGNER)
    expect(localStorage.getItem(JWT_KEY)).toBe(reminted)
  })

  it('leaves the session as it was when the re-mint is refused', async () => {
    await renderSignedOut()
    const token = sessionJwt()
    await loginWith(token)
    mocks.exchangeNip98ForJwt.mockRejectedValueOnce(new Error('rate limited'))

    await act(async () => {
      await expect(held.ctx!.refreshSession()).rejects.toThrow('rate limited')
    })

    expect(status()).toBe('authenticated')
    expect(held.ctx!.jwt).toBe(token)
    expect(localStorage.getItem(JWT_KEY)).toBe(token)
  })
})

describe('AuthProvider login', () => {
  it('drops the previous account’s stored key when the new login has none to keep', async () => {
    localStorage.setItem(SECRET_KEY, 'nsec-of-the-previous-account')
    localStorage.setItem(METHOD_KEY, 'nsec')
    // The silent sign-in with that key fails, leaving it in storage.
    mocks.exchangeNip98ForJwt.mockRejectedValueOnce(new Error('offline'))
    await renderSignedOut()
    expect(localStorage.getItem(SECRET_KEY)).not.toBeNull()
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: sessionJwt() })

    await act(async () => {
      await held.ctx!.login(OTHER_SIGNER, 'extension')
    })

    expect(status()).toBe('authenticated')
    expect(localStorage.getItem(METHOD_KEY)).toBe('extension')
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
  })

  it('stays signed out and stores nothing when the server refuses the login', async () => {
    await renderSignedOut()
    mocks.exchangeNip98ForJwt.mockRejectedValueOnce(
      new Error('Authentication failed (401)')
    )

    await act(async () => {
      await expect(
        held.ctx!.login(SIGNER, 'nsec', { secret: NSEC })
      ).rejects.toThrow('Authentication failed (401)')
    })

    expect(status()).toBe('unauthenticated')
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    expect(localStorage.getItem(METHOD_KEY)).toBeNull()
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
  })

  it('waits for the previous account’s caches to be gone before signing in', async () => {
    await renderSignedOut()
    let cachesGone: () => void = () => {}
    mocks.waitForSessionCacheCleanup.mockReturnValueOnce(
      new Promise<void>(resolve => {
        cachesGone = resolve
      })
    )

    let login: Promise<void> = Promise.resolve()
    act(() => {
      login = held.ctx!.login(SIGNER, 'nsec', { secret: NSEC })
    })
    await flush()
    expect(mocks.exchangeNip98ForJwt).not.toHaveBeenCalled()
    expect(status()).toBe('unauthenticated')

    await act(async () => {
      cachesGone()
      await login
    })
    expect(status()).toBe('authenticated')
  })
})

describe('AuthProvider token storage', () => {
  it('keeps the token in localStorage["lawallet-jwt"] and nowhere else', async () => {
    await renderSignedOut()
    const first = sessionJwt()
    await loginWith(first)

    expect(placesHolding(first)).toEqual([`localStorage:${JWT_KEY}`])

    const second = sessionJwt()
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: second })
    await act(async () => {
      await held.ctx!.refreshSession()
    })

    expect(placesHolding(second)).toEqual([`localStorage:${JWT_KEY}`])
    expect(placesHolding(first)).toEqual([])

    act(() => held.ctx!.logout())

    expect(placesHolding(second)).toEqual([])
  })
})

describe('AuthProvider logout', () => {
  it('clears the token, the signer key, an impersonation stash and every trace of the identity', async () => {
    await renderSignedOut()
    await loginWith(sessionJwt(24 * 60 * 60, { role: Role.ADMIN }))
    localStorage.setItem(RETURN_KEY, JSON.stringify({ jwt: 'admin.jwt' }))
    expect(held.ctx!.isAuthorized(Permission.USERS_READ)).toBe(true)

    act(() => held.ctx!.logout())

    expect(status()).toBe('unauthenticated')
    for (const key of [JWT_KEY, METHOD_KEY, SECRET_KEY, RETURN_KEY]) {
      expect(localStorage.getItem(key)).toBeNull()
    }
    expect(held.ctx).toMatchObject({
      jwt: null,
      pubkey: null,
      role: null,
      permissions: null,
      signer: null,
      loginMethod: null
    })
    expect(held.ctx!.isAuthorized(Permission.USERS_READ)).toBe(false)
    expect(mocks.clearSessionCaches).toHaveBeenCalledOnce()
    expect(mocks.closeAllNwcClients).toHaveBeenCalledOnce()
  })

  it('cancels the pending token refresh', async () => {
    fakeClock()
    renderProvider()
    await advance(0)
    await loginWith(sessionJwt(10 * 60))

    act(() => held.ctx!.logout())
    await advance(20 * MINUTE)

    expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledTimes(1)
    expect(status()).toBe('unauthenticated')
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
  })
})

describe('AuthProvider API client', () => {
  async function getMe() {
    let error: unknown = null
    await act(async () => {
      await held.ctx!.apiClient.get('/api/users/me').catch(err => {
        error = err
      })
    })
    return error
  }

  it('sends the session token with every request', async () => {
    const seen = respond('get', '/api/users/me', { ok: true })
    const { token } = await renderSignedIn()

    expect(await getMe()).toBeNull()

    expect(seen[0].authorization).toBe(`Bearer ${token}`)
  })

  it('sends no credentials while signed out', async () => {
    const seen = respond('get', '/api/users/me', { ok: true })
    await renderSignedOut()

    await getMe()

    expect(seen[0].authorization).toBeNull()
  })

  it('tears the session down when the API answers 401 and there is no token to send', async () => {
    respondError('get', '/api/users/me', 401, 'Unauthorized', 'UNAUTHORIZED')
    await renderSignedOut()
    mocks.clearSessionCaches.mockClear()

    const error = await getMe()

    expect(error).toBeInstanceOf(ApiClientError)
    expect((error as ApiClientError).status).toBe(401)
    expect(status()).toBe('unauthenticated')
    expect(mocks.clearSessionCaches).toHaveBeenCalledOnce()
    expect(mocks.closeAllNwcClients).toHaveBeenCalledOnce()
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
  })

  it('keeps the stored signer key on such a 401, so the next load can sign back in', async () => {
    respondError('get', '/api/users/me', 401, 'Unauthorized', 'UNAUTHORIZED')
    localStorage.setItem(METHOD_KEY, 'bunker')
    localStorage.setItem(SECRET_KEY, 'bunker://relay.example')
    mocks.createBunkerSigner.mockRejectedValue(new Error('relay unreachable'))
    await renderSignedOut()
    mocks.clearSessionCaches.mockClear()

    await getMe()

    expect(status()).toBe('unauthenticated')
    expect(mocks.clearSessionCaches).toHaveBeenCalledOnce()
    expect(localStorage.getItem(METHOD_KEY)).toBe('bunker')
    expect(localStorage.getItem(SECRET_KEY)).toBe('bunker://relay.example')
  })

  it('does not wipe a token that was stored after the request went out anonymous', async () => {
    respondError('get', '/api/users/me', 401, 'Unauthorized', 'UNAUTHORIZED')
    await renderSignedOut()
    mocks.clearSessionCaches.mockClear()
    // e.g. the dev admin login: written to storage, not in memory yet.
    const fresh = sessionJwt()
    localStorage.setItem(JWT_KEY, fresh)

    await getMe()

    expect(localStorage.getItem(JWT_KEY)).toBe(fresh)
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })

  // lib/client/api-client.ts only reports a 401 when it had no token to send
  // ("Permission-denied 401s should not force logout"), so a 401 on a request
  // that carried the session token leaves the session alone. A dead token is
  // caught by validation on the next load or resume instead.
  it('stays signed in when a request that carried the token is answered 401', async () => {
    respondError('get', '/api/users/me', 401, 'Unauthorized', 'UNAUTHORIZED')
    const { token } = await renderSignedIn()
    mocks.clearSessionCaches.mockClear()

    const error = await getMe()

    expect((error as ApiClientError).status).toBe(401)
    expect(status()).toBe('authenticated')
    expect(localStorage.getItem(JWT_KEY)).toBe(token)
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })
})

describe('AuthProvider and other tabs', () => {
  function otherTabChanges(
    key: string,
    newValue: string | null,
    storageArea: Storage = localStorage
  ) {
    return act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key,
          oldValue: 'previous',
          newValue,
          storageArea
        })
      )
    })
  }

  it('signs out here too when another tab logs out', async () => {
    await renderSignedOut()
    await loginWith(sessionJwt())
    mocks.clearSessionCaches.mockClear()

    // The other tab's logout removed everything from the shared storage.
    localStorage.clear()
    await otherTabChanges(JWT_KEY, null)

    expect(status()).toBe('unauthenticated')
    expect(held.ctx).toMatchObject({ jwt: null, pubkey: null, signer: null })
    expect(mocks.clearSessionCaches).toHaveBeenCalledOnce()
    expect(mocks.closeAllNwcClients).toHaveBeenCalledOnce()
  })

  it.each([
    ['another key was removed', 'lawallet-theme', null, 'local'],
    ['the token was replaced by a newer one', JWT_KEY, 'newer.jwt', 'local'],
    ['the removal was in sessionStorage', JWT_KEY, null, 'session']
  ] as const)('stays signed in when %s', async (_label, key, value, area) => {
    await renderSignedOut()
    const token = sessionJwt()
    await loginWith(token)
    mocks.clearSessionCaches.mockClear()

    await otherTabChanges(
      key,
      value,
      area === 'local' ? localStorage : sessionStorage
    )

    expect(status()).toBe('authenticated')
    expect(held.ctx!.jwt).toBe(token)
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })
})

describe('AuthProvider back/forward cache', () => {
  function pageShown(persisted: boolean) {
    return act(async () => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }))
    })
  }

  it('re-checks a token the server never confirmed when the page is restored from history', async () => {
    const token = sessionJwt()
    localStorage.setItem(JWT_KEY, token)
    mocks.validateJwt.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderProvider()
    await waitFor(() => expect(mocks.validateJwt).toHaveBeenCalledTimes(1))
    await flush()
    expect(status()).toBe('authenticated')

    // An ordinary page show is not a restore.
    await pageShown(false)
    expect(mocks.validateJwt).toHaveBeenCalledTimes(1)

    mocks.validateJwt.mockRejectedValueOnce(rejected(401))
    await pageShown(true)

    await waitFor(() => expect(status()).toBe('unauthenticated'))
    expect(mocks.validateJwt).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
  })
})

describe('AuthProvider signer after a reload', () => {
  it.each(['nsec', 'email'])(
    'rebuilds the signer of a %s session from the stored key',
    async method => {
      await renderSignedIn(sessionJwt(), {
        [METHOD_KEY]: method,
        [SECRET_KEY]: NSEC
      })

      await waitFor(() =>
        expect(screen.getByTestId('signer')).toHaveTextContent('yes')
      )
      expect(mocks.createNsecSigner).toHaveBeenCalledWith(NSEC)
      expect(held.ctx!.signer).toBe(SIGNER)
      expect(held.ctx!.loginMethod).toBe(method)
    }
  )

  it('reconnects to the browser extension, which stores no key', async () => {
    mocks.hasBrowserExtension.mockReturnValue(true)
    mocks.createBrowserSigner.mockReturnValue(OTHER_SIGNER)

    await renderSignedIn(sessionJwt(), { [METHOD_KEY]: 'extension' })

    await waitFor(() => expect(held.ctx!.signer).toBe(OTHER_SIGNER))
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
  })

  it.each([
    ['is not installed anymore', false],
    ['fails to connect', true]
  ])(
    'keeps an extension session signed in, without a signer, when the extension %s',
    async (_label, installed) => {
      mocks.hasBrowserExtension.mockReturnValue(installed)
      mocks.createBrowserSigner.mockImplementation(() => {
        throw new Error('window.nostr is not available')
      })

      const { token } = await renderSignedIn(sessionJwt(), {
        [METHOD_KEY]: 'extension'
      })
      await flush()

      expect(status()).toBe('authenticated')
      expect(screen.getByTestId('signer')).toHaveTextContent('no')
      expect(localStorage.getItem(JWT_KEY)).toBe(token)
    }
  )

  it('keeps a bunker session and its URL when the bunker cannot be reached', async () => {
    mocks.createBunkerSigner.mockRejectedValue(new Error('relay unreachable'))

    await renderSignedIn(sessionJwt(), {
      [METHOD_KEY]: 'bunker',
      [SECRET_KEY]: 'bunker://relay.example'
    })
    await flush()

    expect(status()).toBe('authenticated')
    expect(screen.getByTestId('signer')).toHaveTextContent('no')
    // Kept for a later retry.
    expect(localStorage.getItem(SECRET_KEY)).toBe('bunker://relay.example')
  })

  it('drops a stored nsec that no longer parses instead of failing every reload', async () => {
    mocks.createNsecSigner.mockImplementation(() => {
      throw new Error('bad key')
    })

    await renderSignedIn(sessionJwt(), {
      [METHOD_KEY]: 'nsec',
      [SECRET_KEY]: 'garbage'
    })

    await waitFor(() => expect(localStorage.getItem(SECRET_KEY)).toBeNull())
    expect(status()).toBe('authenticated')
    expect(screen.getByTestId('signer')).toHaveTextContent('no')
  })
})

describe('AuthProvider signer unlock', () => {
  /** A signed-in session that lost its signer, and a pending request for one. */
  async function requestSignerWithoutOne(method = 'bunker') {
    const { token } = await renderSignedIn(sessionJwt(), {
      [METHOD_KEY]: method
    })
    await flush()
    let outcome: Promise<NostrSigner | string> = Promise.resolve('unset')
    act(() => {
      outcome = held
        .ctx!.requestSigner()
        .catch((err: Error) => `rejected: ${err.message}`)
    })
    const dialog = within(
      await screen.findByRole('dialog', {}, { timeout: 4000 })
    )
    return { token, outcome, dialog }
  }

  it('asks for the key, hands the signer to the caller and keeps the session token', async () => {
    const user = userEvent.setup()
    const { token, outcome, dialog } = await requestSignerWithoutOne()

    expect(
      dialog.getByRole('heading', { name: 'Unlock signer' })
    ).toBeInTheDocument()
    await user.type(dialog.getByPlaceholderText(en.auth.nsecPlaceholder), NSEC)
    await user.click(dialog.getByRole('button', { name: 'Unlock' }))

    expect(await outcome).toBe(SIGNER)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(held.ctx!.signer).toBe(SIGNER)
    // Stored under the method actually used, so the next reload is silent.
    expect(held.ctx!.loginMethod).toBe('nsec')
    expect(localStorage.getItem(METHOD_KEY)).toBe('nsec')
    expect(localStorage.getItem(SECRET_KEY)).toBe(NSEC)
    // No new login: same token, no NIP-98 exchange.
    expect(mocks.exchangeNip98ForJwt).not.toHaveBeenCalled()
    expect(held.ctx!.jwt).toBe(token)
    expect(localStorage.getItem(JWT_KEY)).toBe(token)

    // Now in memory: the next caller gets it without a prompt.
    await expect(held.ctx!.requestSigner()).resolves.toBe(SIGNER)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rejects the caller when the dialog is dismissed, leaving the session signed in', async () => {
    const user = userEvent.setup()
    const { token, outcome } = await requestSignerWithoutOne()

    await user.keyboard('{Escape}')

    expect(await outcome).toBe('rejected: Signer unlock cancelled')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(status()).toBe('authenticated')
    expect(held.ctx!.signer).toBeNull()
    expect(localStorage.getItem(JWT_KEY)).toBe(token)
    expect(localStorage.getItem(METHOD_KEY)).toBe('bunker')
  })

  it('drops a stored key that no longer parses and asks for it again', async () => {
    await renderSignedIn(sessionJwt(), { [METHOD_KEY]: 'email' })
    await flush()
    // Appears after mount (e.g. written by another tab), and is not a key.
    localStorage.setItem(SECRET_KEY, 'garbage')
    mocks.createNsecSigner.mockImplementation(() => {
      throw new Error('bad key')
    })

    act(() => {
      void held.ctx!.requestSigner().catch(() => {})
    })

    expect(
      await screen.findByRole('dialog', {}, { timeout: 4000 })
    ).toBeInTheDocument()
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
  })
})

describe('AuthProvider permissions', () => {
  it('answers from the role of the session', async () => {
    await renderSignedIn(sessionJwt(24 * 60 * 60, { role: Role.VIEWER }))

    expect(held.ctx!.isAuthorized(Permission.SETTINGS_READ)).toBe(true)
    expect(held.ctx!.isAuthorized(Permission.SETTINGS_WRITE)).toBe(false)
    expect(held.ctx!.isAuthorized(Permission.CARDS_WRITE)).toBe(false)
  })

  it('authorizes nothing while signed out', async () => {
    await renderSignedOut()

    for (const permission of Object.values(Permission)) {
      expect(held.ctx!.isAuthorized(permission)).toBe(false)
    }
  })
})

describe('useAuth', () => {
  it('refuses to be used outside an AuthProvider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => render(<Capture />)).toThrow(
      'useAuth must be used within an AuthProvider'
    )

    vi.restoreAllMocks()
  })
})
