import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { http } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null, loading: false })
}))
vi.mock('@/lib/client/nip05-claim-status', () => ({
  useVerifiedNip05: () => null
}))
vi.mock('@/lib/client/changelog', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/changelog')>()),
  loadReleases: vi.fn(async () => [])
}))

import { AdminSidebar } from '@/components/admin/admin-sidebar'
import { SidebarProvider } from '@/components/ui/sidebar'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const SETTINGS = '/api/settings'
const SWAPS = '/api/wallet/swaps'

function renderSidebar() {
  render(
    <SidebarProvider>
      <AdminSidebar />
    </SidebarProvider>
  )
}

const swapsLink = () => screen.queryByRole('link', { name: 'Swaps' })

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.pathname = '/admin'
  respond('get', '/api/plugins', { plugins: [] })
  server.use(http.get('*/api/version', () => new Promise(() => {})))
})

describe('the Swaps entry of the admin menu', () => {
  it('stays for a user with swaps after the providers are switched off', async () => {
    respond('get', SETTINGS, { integration_wapu: 'false' })
    respond('get', SWAPS, { items: [], total: 1, page: 1, pageSize: 1 })
    renderSidebar()

    expect(await screen.findByRole('link', { name: 'Swaps' })).toHaveAttribute(
      'href',
      '/admin/swaps'
    )
  })

  it('stays for a user with swaps when the settings fail to load', async () => {
    respondError('get', SETTINGS, 500, 'database unavailable')
    respond('get', SWAPS, { items: [], total: 1, page: 1, pageSize: 1 })
    renderSidebar()

    expect(
      await screen.findByRole('link', { name: 'Swaps' })
    ).toBeInTheDocument()
  })

  it('is hidden from a user without swaps while no provider is on', async () => {
    respond('get', SETTINGS, { integration_wapu: 'false' })
    const seen = respond('get', SWAPS, {
      items: [],
      total: 0,
      page: 1,
      pageSize: 1
    })
    renderSidebar()

    await vi.waitFor(() => expect(seen).toHaveLength(1))
    await settle(60)
    expect(swapsLink()).toBeNull()
  })

  it('shows for everybody while a provider is on, without asking for their swaps', async () => {
    respond('get', SETTINGS, { integration_bullbitcoin: 'true' })
    const seen = respond('get', SWAPS, {
      items: [],
      total: 0,
      page: 1,
      pageSize: 1
    })
    renderSidebar()

    expect(
      await screen.findByRole('link', { name: 'Swaps' })
    ).toBeInTheDocument()
    await settle(60)
    expect(seen).toHaveLength(0)
  })
})
