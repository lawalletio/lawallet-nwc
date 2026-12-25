import { vi } from 'vitest'
import { hasPermission, type Role } from '@/lib/auth/permissions'
import { createApiClient } from '@/lib/client/api-client'
import type { AuthContextValue } from '@/components/admin/auth-context'

export const SESSION_JWT = 'test.jwt.token'
export const SESSION_PUBKEY = 'a'.repeat(64)

/**
 * What `useAuth()` returns for a signed-in account of `role`, for component
 * tests that mock the auth context:
 *
 *   vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
 *   vi.mocked(useAuth).mockReturnValue(sessionOf(Role.VIEWER))
 *
 * `isAuthorized` answers from the real role → permission map, so a test about
 * "what does a VIEWER see" follows the map instead of restating it. The
 * `apiClient` is the real one: play the server with MSW.
 */
export function sessionOf(
  role: Role | null,
  overrides: Partial<AuthContextValue> = {}
): AuthContextValue {
  return {
    status: 'authenticated',
    jwt: SESSION_JWT,
    pubkey: SESSION_PUBKEY,
    role,
    permissions: [],
    signer: null,
    storedBunkerRefused: false,
    loginMethod: 'nsec',
    login: vi.fn(async () => {}),
    logout: vi.fn(),
    isAuthorized: permission =>
      role !== null && hasPermission(role, permission),
    apiClient: createApiClient({ getToken: () => SESSION_JWT }),
    requestSigner: vi.fn(),
    refreshSession: vi.fn(async () => true),
    ...overrides
  }
}
