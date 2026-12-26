import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import { sessionOf } from '@/tests/helpers/admin-session'

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null })
}))

import { AdminSidebar } from '@/components/admin/admin-sidebar'
import { useAuth } from '@/components/admin/auth-context'
import { SidebarProvider } from '@/components/ui/sidebar'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

function renderSidebar(role: Role) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  render(
    <SidebarProvider>
      <AdminSidebar />
    </SidebarProvider>
  )
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/plugins', { plugins: [] })
  respond('get', '/api/settings', {
    domain: 'lawallet.example',
    domain_verified: 'true'
  })
})

describe('AdminSidebar', () => {
  it('shows Activity to an operator, who may read it', async () => {
    renderSidebar(Role.OPERATOR)

    expect(
      await screen.findByRole('link', { name: 'Activity' })
    ).toHaveAttribute('href', '/admin/activity')
  })

  it('asks to set up a domain that is not verified, not one it could not read', async () => {
    const reads = respondError('get', '/api/settings', 500, 'Something broke')
    renderSidebar(Role.ADMIN)
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
    await settle()
    expect(screen.queryByText('Set up domain')).toBeNull()
  })

  it('asks an admin to set up a missing domain', async () => {
    respond('get', '/api/settings', { domain: '' })
    renderSidebar(Role.ADMIN)

    expect(await screen.findByText('Set up domain')).toBeInTheDocument()
  })
})
