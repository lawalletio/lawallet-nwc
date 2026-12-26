import { beforeEach, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'

// The real AuthProvider and setup wizard together: the wizard's own tests
// replace the auth context, so they cannot see what claiming root leaves in
// storage.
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
import { Role } from '@/lib/auth/permissions'
import { respond } from '@/tests/helpers/client-hooks'

const PUBKEY = 'f'.repeat(64)
const SIGNER = {
  getPublicKey: async () => PUBKEY,
  signEvent: vi.fn()
} as unknown as NostrSigner

const claims = (role: Role) => ({
  valid: true,
  pubkey: PUBKEY,
  role,
  permissions: [],
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString()
})

const held: { auth: AuthContextValue | null } = { auth: null }
function Capture() {
  const auth = useAuth()
  held.auth = auth
  return null
}

beforeEach(() => {
  localStorage.clear()
  mocks.validateJwt.mockReset().mockResolvedValue(claims(Role.USER))
  mocks.exchangeNip98ForJwt.mockReset().mockResolvedValue({ token: 'user-jwt' })
})

it.each([
  ['nsec', 'a'.repeat(64)],
  ['bunker', `bunker://${PUBKEY}?relay=wss%3A%2F%2Frelay.example.com`]
] as const)(
  'keeps the credential that restores a %s session when its account claims root',
  async (method, secret) => {
    respond('get', '/api/admin/assign', { hasRoot: false, canAssignRoot: true })
    respond('post', '/api/admin/assign', { message: 'ok', pubkey: PUBKEY })
    render(
      <AuthProvider>
        <Capture />
        <SetupWizard />
      </AuthProvider>
    )
    await waitFor(() => expect(held.auth!.status).toBe('unauthenticated'))
    await act(() => held.auth!.login(SIGNER, method, { secret }))
    expect(localStorage.getItem('lawallet-signer-secret')).toBe(secret)

    mocks.exchangeNip98ForJwt.mockResolvedValue({ token: 'admin-jwt' })
    mocks.validateJwt.mockResolvedValue(claims(Role.ADMIN))
    await userEvent.click(
      await screen.findByRole('button', { name: 'Confirm' })
    )

    await waitFor(() => expect(held.auth!.role).toBe(Role.ADMIN))
    expect(localStorage.getItem('lawallet-jwt')).toBe('admin-jwt')
    expect(localStorage.getItem('lawallet-login-method')).toBe(method)
    expect(localStorage.getItem('lawallet-signer-secret')).toBe(secret)
  }
)
