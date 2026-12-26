import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'

// The real AuthProvider, setup wizard and dev impersonation together: an
// imported passkey's key and token must not reach storage through any of them.
const mocks = vi.hoisted(() => ({
  validateJwt: vi.fn(),
  exchangeNip98ForJwt: vi.fn()
}))
vi.mock('@/lib/client/auth-api', async original => ({
  ...(await original<typeof import('@/lib/client/auth-api')>()),
  ...mocks
}))
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null, loading: false })
}))
vi.mock('@/lib/nip98-client', () => ({
  createNip98Token: vi.fn(async () => 'Nostr signed-event')
}))
vi.mock('@/lib/client/cache/session-cache', () => ({
  clearSessionCaches: vi.fn(async () => {}),
  waitForSessionCacheCleanup: vi.fn(async () => {})
}))
vi.mock('@/lib/client/nwc/nwc-client', () => ({ closeAllNwcClients: vi.fn() }))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))

import {
  AuthProvider,
  useAuth,
  type AuthContextValue
} from '@/components/admin/auth-context'
import { SetupWizard } from '@/components/admin/setup-wizard'
import { startImpersonation } from '@/lib/client/dev-impersonation'
import { Role } from '@/lib/auth/permissions'
import { respond } from '@/tests/helpers/client-hooks'

const KEY = 'a'.repeat(64)
const PUBKEY = 'f'.repeat(64)
const SIGNER = {
  getPublicKey: async () => PUBKEY,
  signEvent: vi.fn()
} as unknown as NostrSigner

const claims = (role: Role, expiresInMs = 3_600_000) => ({
  valid: true,
  pubkey: PUBKEY,
  role,
  permissions: [],
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + expiresInMs).toISOString()
})

const held: { auth: AuthContextValue | null } = { auth: null }
function Capture() {
  const auth = useAuth()
  held.auth = auth
  return null
}

async function signIn(persistence?: 'memory', signal?: AbortSignal) {
  await act(async () => {
    await held.auth!.login(SIGNER, 'passkey', {
      secret: KEY,
      persistence,
      signal
    })
  })
}

async function mount(wizard = false) {
  render(
    <AuthProvider>
      <Capture />
      {wizard && <SetupWizard />}
    </AuthProvider>
  )
  await waitFor(() => expect(held.auth!.status).toBe('unauthenticated'))
}

/** Everything a script on this origin could read later. */
const stored = () => JSON.stringify({ ...localStorage, ...sessionStorage })

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  mocks.validateJwt.mockReset().mockResolvedValue(claims(Role.USER))
  mocks.exchangeNip98ForJwt.mockReset().mockResolvedValue({ token: 'user-jwt' })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('a temporary passkey session', () => {
  async function claimRoot() {
    respond('post', '/api/admin/assign', { message: 'ok', pubkey: PUBKEY })
    mocks.exchangeNip98ForJwt.mockResolvedValue({ token: 'admin-jwt' })
    mocks.validateJwt.mockResolvedValue(claims(Role.ADMIN))
    await userEvent.click(
      await screen.findByRole('button', { name: 'Confirm' })
    )
    await waitFor(() => expect(held.auth!.role).toBe(Role.ADMIN))
  }

  it('stays in memory when its account claims root', async () => {
    respond('get', '/api/admin/assign', { hasRoot: false, canAssignRoot: true })
    await mount(true)
    await signIn('memory')
    await claimRoot()
    expect(held.auth!.jwt).toBe('admin-jwt')
    expect(held.auth!.signer).toBe(SIGNER)
    expect(stored()).not.toContain('admin-jwt')
    expect(stored()).not.toContain(KEY)
  })

  it('leaves a persistent session its saved key when its account claims root', async () => {
    respond('get', '/api/admin/assign', { hasRoot: false, canAssignRoot: true })
    await mount(true)
    await signIn()
    await claimRoot()
    expect(localStorage.getItem('lawallet-jwt')).toBe('admin-jwt')
    expect(localStorage.getItem('lawallet-signer-secret')).toBe(KEY)
  })

  it('gives dev impersonation nothing to stash', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    await mount()
    await signIn('memory')
    await expect(startImpersonation('b'.repeat(64))).rejects.toThrow(
      'An admin session is required'
    )
    expect(stored()).not.toContain(KEY)
    expect(stored()).not.toContain('user-jwt')
    expect(localStorage.getItem('lawallet-impersonator-return')).toBeNull()
  })

  it('takes the place of a saved session instead of sitting next to it', async () => {
    await mount()
    await signIn()
    expect(localStorage.getItem('lawallet-signer-secret')).toBe(KEY)
    await signIn('memory')
    expect(stored()).not.toContain(KEY)
    expect(stored()).not.toContain('user-jwt')
  })

  it('does not start with a token that already expired', async () => {
    await mount()
    mocks.validateJwt.mockResolvedValue(claims(Role.USER, -1000))
    await signIn('memory')
    expect(held.auth!.status).toBe('unauthenticated')
    expect(held.auth!.signer).toBeNull()
    expect(stored()).not.toContain(KEY)
  })

  it('leaves a session another tab saved alone, during and after', async () => {
    await mount()
    await signIn('memory')
    localStorage.setItem('lawallet-jwt', 'other-tab-jwt')
    localStorage.setItem('lawallet-signer-secret', KEY)
    act(() => held.auth!.logout())
    expect(localStorage.getItem('lawallet-jwt')).toBe('other-tab-jwt')
    expect(localStorage.getItem('lawallet-signer-secret')).toBe(KEY)
    // The deadline belonged to the session that ended.
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 2 * 3_600_000)
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      expect(localStorage.getItem('lawallet-signer-secret')).toBe(KEY)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps what the API answers off the device', async () => {
    respond('get', '/api/users/me', { nwcString: 'nostr+walletconnect://x' })
    const { useApi, clearApiCache } = await import('@/lib/client/hooks/use-api')
    function Me() {
      const { data } = useApi<{ nwcString: string }>('/api/users/me')
      return <p>{data?.nwcString}</p>
    }
    render(
      <AuthProvider>
        <Capture />
        <Me />
      </AuthProvider>
    )
    await waitFor(() => expect(held.auth!.status).toBe('unauthenticated'))
    const cached = () => localStorage.getItem('lawallet-api-cache')
    const settle = () => act(() => new Promise(done => setTimeout(done, 700)))
    await signIn('memory')
    await screen.findByText('nostr+walletconnect://x')
    await settle()
    expect(cached()).toBeNull()
    act(() => held.auth!.logout())
    clearApiCache() // what logout's cleanup, mocked here, does
    await signIn()
    await screen.findByText('nostr+walletconnect://x')
    await settle()
    expect(cached()).toContain('nostr+walletconnect://x')
  })

  it('signs nothing after its deadline', async () => {
    await mount()
    await signIn('memory')
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 2 * 3_600_000)
    try {
      await act(async () => {
        await expect(held.auth!.requestSigner()).rejects.toThrow('expired')
      })
      expect(held.auth!.status).toBe('unauthenticated')
    } finally {
      clock.mockRestore()
    }
  })

  it('drops a token that arrives after its deadline', async () => {
    await mount()
    await signIn('memory')
    let answer!: (value: { token: string }) => void
    mocks.exchangeNip98ForJwt.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve
      })
    )
    let refreshing!: Promise<boolean>
    act(() => {
      refreshing = held.auth!.refreshSession()
    })
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + 2 * 3_600_000)
    try {
      await act(async () => {
        answer({ token: 'late-jwt' })
        expect(await refreshing).toBe(false)
      })
      expect(held.auth!.jwt).toBeNull()
      expect(stored()).not.toContain('late-jwt')
    } finally {
      clock.mockRestore()
    }
  })

  it('does not replace a sign-in that started after it', async () => {
    await mount()
    let answer!: (value: { token: string }) => void
    mocks.exchangeNip98ForJwt.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve
      })
    )
    let first!: Promise<void>
    act(() => {
      first = held.auth!.login(SIGNER, 'passkey', {
        secret: KEY,
        persistence: 'memory'
      })
    })
    const superseded = expect(first).rejects.toThrow('Session changed')
    await waitFor(() =>
      expect(mocks.exchangeNip98ForJwt).toHaveBeenCalledTimes(1)
    )
    mocks.exchangeNip98ForJwt.mockResolvedValueOnce({ token: 'second-jwt' })
    await signIn('memory')
    await act(async () => {
      answer({ token: 'first-jwt' })
      await superseded
    })
    expect(held.auth!.jwt).toBe('second-jwt')
  })
})
