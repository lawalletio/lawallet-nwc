import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('@/components/admin/stat-card', async () =>
  (await import('@/tests/helpers/admin-page')).statCardMock()
)

// Each block of the home page has its own tests. Here they only say which
// one the page chose and what it was given.
vi.mock('@/components/admin/register-address-banner', () => ({
  RegisterAddressBanner: ({
    lightningAddress
  }: {
    lightningAddress: string | null
  }) => <p>Register banner for {lightningAddress ?? 'no address'}</p>
}))
vi.mock('@/components/admin/claim-address-empty-state', () => ({
  ClaimAddressEmptyState: ({ onClaim }: { onClaim: () => void }) => (
    <button onClick={onClaim}>Claim your address</button>
  )
}))
vi.mock('@/components/admin/identity-circles', () => ({
  IdentityCircles: () => <p>Identity circles</p>
}))
vi.mock('@/components/admin/lightning-address-hero', () => ({
  LightningAddressHero: ({
    address,
    configureHref
  }: {
    address: string
    configureHref: string
  }) => <a href={configureHref}>Configure {address}</a>
}))
vi.mock('@/components/admin/nwc-card', () => ({
  NwcCard: ({ username }: { username?: string | null }) => (
    <p>NWC card for {username ?? 'nobody'}</p>
  )
}))
vi.mock('@/components/admin/address-routing-shortcuts', () => ({
  AddressRoutingShortcuts: ({ username }: { username: string }) => (
    <p>Routing shortcuts for {username}</p>
  ),
  AddressRedirectCard: ({
    username,
    redirect
  }: {
    username: string
    redirect: string
  }) => (
    <p>
      {username} forwards to {redirect}
    </p>
  )
}))

import AdminDashboardPage from '@/app/admin/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

const ME = '/api/users/me'
const COUNTS = '/api/users/counts'

function me(overrides: Record<string, unknown> = {}) {
  return {
    userId: 'u-1',
    lightningAddress: 'alice@lawallet.io',
    primaryAddressMode: 'CUSTOM_NWC',
    primaryUsername: 'alice',
    primaryRedirect: null,
    ...overrides
  }
}

async function showHome(overrides: Record<string, unknown> = {}) {
  const requests = respond('get', ME, me(overrides))
  render(<AdminDashboardPage />)
  await screen.findByText(/^Register banner for/)
  return requests
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  respond('get', COUNTS, { total: 42 })
})

describe('/admin', () => {
  describe('when the account cannot be loaded', () => {
    it('shows the failure with a retry and none of the cards built on the account', async () => {
      respondError('get', ME, 500, 'database unavailable')
      render(<AdminDashboardPage />)

      expect(
        await screen.findByText("Couldn't load your account")
      ).toBeInTheDocument()
      expect(screen.getByText('database unavailable')).toBeInTheDocument()
      expect(screen.queryByText(/^Register banner/)).toBeNull()
      expect(screen.queryByText(/^NWC card/)).toBeNull()
      expect(
        screen.queryByRole('button', { name: 'Claim your address' })
      ).toBeNull()
      expect(screen.queryByRole('group', { name: 'Total users' })).toBeNull()
    })

    it('loads the home once the retry succeeds', async () => {
      respondError('get', ME, 500, 'database unavailable')
      const user = userEvent.setup()
      render(<AdminDashboardPage />)
      await screen.findByText('database unavailable')

      respond('get', ME, me())
      await user.click(screen.getByRole('button', { name: 'Retry' }))

      expect(
        await screen.findByRole('link', { name: 'Configure alice@lawallet.io' })
      ).toBeInTheDocument()
      expect(screen.queryByText('database unavailable')).toBeNull()
    })

    it('keeps the home, and the way to claim an address, when a later read fails', async () => {
      signInAs(Role.USER)
      await showHome({ lightningAddress: null })
      const claim = screen.getByRole('button', { name: 'Claim your address' })

      const failed = respondError('get', ME, 500, 'database unavailable')
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(failed).toHaveLength(1))
      await settle()

      expect(claim).toBeInTheDocument()
      expect(screen.queryByText('database unavailable')).toBeNull()
    })

    it('requests nothing about the account before the session is known', async () => {
      signInAs(null, { status: 'loading' })
      const requests = respond('get', ME, me())
      render(<AdminDashboardPage />)

      await settle()
      expect(requests).toHaveLength(0)
      expect(screen.queryByText(/^Register banner/)).toBeNull()
    })
  })

  describe('a member without an address', () => {
    it('is invited to claim one and taken to the registration page', async () => {
      signInAs(Role.USER)
      const user = userEvent.setup()
      await showHome({
        lightningAddress: null,
        primaryAddressMode: null,
        primaryUsername: null
      })

      expect(
        screen.getByText('Register banner for no address')
      ).toBeInTheDocument()
      expect(screen.queryByText('Identity circles')).toBeNull()
      expect(screen.getByText('NWC card for nobody')).toBeInTheDocument()

      await user.click(
        screen.getByRole('button', { name: 'Claim your address' })
      )

      expect(nav.router.push).toHaveBeenCalledWith('/admin/addresses/register')
    })
  })

  describe('a member with an address', () => {
    it('sees their address with a link to configure it, and no instance statistics', async () => {
      signInAs(Role.USER)
      const counts = respond('get', COUNTS, { total: 42 })
      await showHome()

      expect(
        screen.getByRole('link', { name: 'Configure alice@lawallet.io' })
      ).toHaveAttribute('href', '/admin/addresses/alice')
      expect(screen.getByText('Identity circles')).toBeInTheDocument()
      expect(screen.getByText('NWC card for alice')).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Claim your address' })
      ).toBeNull()
      expect(screen.queryByRole('group', { name: 'Total users' })).toBeNull()
      expect(counts).toHaveLength(0)
    })

    it.each([
      ['ALIAS', 'pay@other.example', 'alice forwards to pay@other.example'],
      [
        'PROXY_ALIAS',
        'cold@other.example',
        'alice forwards to cold@other.example'
      ],
      ['ALIAS', null, 'Routing shortcuts for alice'],
      ['IDLE', null, 'Routing shortcuts for alice']
    ])(
      'replaces the wallet card for a %s address redirecting to %s',
      async (primaryAddressMode, primaryRedirect, shown) => {
        await showHome({ primaryAddressMode, primaryRedirect })

        expect(screen.getByText(shown)).toBeInTheDocument()
        expect(screen.queryByText(/^NWC card/)).toBeNull()
      }
    )

    it('shows no routing card for a forwarding mode with no primary address to route', async () => {
      await showHome({ primaryAddressMode: 'IDLE', primaryUsername: null })

      expect(screen.queryByText(/^Routing shortcuts/)).toBeNull()
      expect(screen.queryByText(/forwards to/)).toBeNull()
      expect(screen.queryByText(/^NWC card/)).toBeNull()
    })
  })

  describe('a role that may read users', () => {
    it('sees the instance figures, linked to the users list, instead of the claim prompt', async () => {
      signInAs(Role.OPERATOR)
      // An owner can have several addresses, so the two totals differ.
      respond('get', '/api/lightning-addresses/counts', { total: 57 })
      await showHome({ lightningAddress: null, primaryUsername: null })

      const users = within(
        await screen.findByRole('group', { name: 'Total users' })
      )
      expect(await users.findByText('42')).toBeInTheDocument()
      expect(
        users.getByRole('link', { name: 'Open Total users' })
      ).toHaveAttribute('href', '/admin/users')
      expect(
        screen.queryByRole('button', { name: 'Claim your address' })
      ).toBeNull()
    })
  })
})
