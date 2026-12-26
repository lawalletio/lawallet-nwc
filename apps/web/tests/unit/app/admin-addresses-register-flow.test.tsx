import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { Role } from '@/lib/auth/permissions'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import RegisterAddressPage from '@/app/admin/addresses/register/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ADDRESSES = '/api/wallet/addresses'
const ADMIN_ONLY = 'Address registration is admin-only'

const settings = (more = {}) =>
  respond('get', '/api/settings', { domain: 'wallet.test', ...more })

/** Registers the name the link brought. */
async function register() {
  const user = userEvent.setup()
  render(<RegisterAddressPage />)
  const create = await screen.findByRole('button', { name: 'Create' })
  await waitFor(() => expect(create).toBeEnabled())
  await user.click(create)
  await screen.findByText('Address registered.')
  return user
}

beforeEach(() => {
  sessionStorage.clear()
  clearApiCache()
  resetPage()
  signInAs(Role.USER)
  nav.search = 'username=Ana.'
  settings()
  respond('get', ADDRESSES, [{ username: 'first' }])
  respond('get', '/api/lightning-addresses/check', { available: true })
})

describe('registering an address from its own page', () => {
  it('registers the name of the link, cleaned, and leads to its settings', async () => {
    const created = respond('post', ADDRESSES, { username: 'ana' })
    const user = await register()
    expect(created[0].body).toMatchObject({ username: 'ana' })

    await user.click(screen.getByRole('button', { name: 'Configure' }))
    expect(nav.router.push).toHaveBeenCalledExactlyOnceWith(
      '/admin/addresses/ana'
    )
  })

  it('leads to the dashboard by itself after the first address of the account', async () => {
    respond('get', ADDRESSES, [])
    respond('post', ADDRESSES, { username: 'ana' })
    await register()
    expect(nav.router.replace).not.toHaveBeenCalled()

    await waitFor(
      () =>
        expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith('/admin'),
      { timeout: 4000 }
    )
  })

  it('still offers the settings when the other addresses could not be read', async () => {
    respondError('get', ADDRESSES, 500, 'down')
    respond('post', ADDRESSES, { username: 'ana' })
    await register()
    expect(
      screen.getByRole('button', { name: 'Configure' })
    ).toBeInTheDocument()
  })

  it('returns to the list when it is closed', async () => {
    const user = userEvent.setup()
    render(<RegisterAddressPage />)
    await user.click(await screen.findByRole('button', { name: 'Close' }))
    expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith(
      '/admin/addresses'
    )
  })
})

describe('when only admins may register addresses', () => {
  beforeEach(() => {
    settings({ registration_user_enabled: 'false' })
  })

  it.each([Role.USER, Role.VIEWER, Role.OPERATOR])(
    'tells a %s so instead of showing the form',
    async role => {
      signInAs(role)
      const user = userEvent.setup()
      render(<RegisterAddressPage />)

      expect(await screen.findByRole('alert')).toHaveTextContent(ADMIN_ONLY)
      expect(screen.queryByRole('textbox')).toBeNull()
      await user.click(
        screen.getByRole('button', { name: 'Back to addresses' })
      )
      expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith(
        '/admin/addresses'
      )
    }
  )

  it('shows an admin the form', async () => {
    signInAs(Role.ADMIN)
    render(<RegisterAddressPage />)
    expect(await screen.findByLabelText('Username')).toHaveValue('ana')
    expect(screen.queryByText(ADMIN_ONLY)).toBeNull()
  })

  it('shows nothing to somebody who is not signed in', async () => {
    signInAs(null, { status: 'unauthenticated' })
    render(<RegisterAddressPage />)
    await settle(50)
    expect(screen.queryByText('Register address')).toBeNull()
  })
})
