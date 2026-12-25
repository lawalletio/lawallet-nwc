import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => mocks.auth
}))

import { ProfileScreen } from '@/components/wallet/settings/profile-screen'
import { NostrProfileProvider } from '@/lib/client/nostr-profile'

const PUBKEY = 'b'.repeat(64)

beforeEach(() => {
  window.localStorage.clear()
  mocks.auth = {
    status: 'authenticated',
    pubkey: PUBKEY,
    apiClient: {
      post: vi.fn(async () => ({
        profiles: [
          {
            pubkey: PUBKEY,
            name: 'ana',
            displayName: 'Ana',
            about: 'Bitcoiner',
            fetchedAt: Date.now()
          }
        ]
      }))
    }
  }
})

// profile-screen.tsx fills the form on the first render, before the lookup has
// started. The form stays blank, and saving it publishes an empty bio.
it.fails(
  'fills the form once a profile that was not saved here arrives',
  async () => {
    render(
      <NostrProfileProvider>
        <ProfileScreen />
      </NostrProfileProvider>
    )

    await waitFor(() =>
      expect(screen.getByLabelText('About')).toHaveValue('Bitcoiner')
    )
  }
)
