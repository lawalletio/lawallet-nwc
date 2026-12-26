import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { respond } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null })
}))
vi.mock('@/components/admin/whats-new-dialog', () => ({
  WhatsNewDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Release notes" /> : null
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { AdminSidebar } from '@/components/admin/admin-sidebar'
import { SidebarProvider } from '@/components/ui/sidebar'
import { Role } from '@/lib/auth/permissions'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { toNpub } from '@/lib/client/format'

const PUBKEY = 'a'.repeat(64)
const RELEASE = 'https://github.com/lawalletio/lawallet-nwc/releases/tag/v9'

function mount(props: { disabled?: boolean } = {}) {
  const user = userEvent.setup()
  render(
    <SidebarProvider>
      <AdminSidebar {...props} />
    </SidebarProvider>
  )
  return user
}

const serveSettings = (settings: object = {}) =>
  respond('get', '/api/settings', {
    domain: 'lawallet.example',
    domain_verified: 'true',
    integration_wapu: 'true',
    ...settings
  })
const serveVersion = (updateAvailable: boolean) =>
  respond('get', '/api/version', {
    currentVersion: '1',
    latestVersion: '9.0.0',
    releaseUrl: RELEASE,
    updateAvailable
  })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetPage()
  signInAs(Role.ADMIN, { pubkey: PUBKEY, loginMethod: 'bunker' })
  respond('get', '/api/plugins', { plugins: [] })
  serveSettings()
  serveVersion(false)
})
afterEach(() => vi.restoreAllMocks())

const link = (name: string) => screen.queryByRole('link', { name })
const button = (name: string | RegExp) => screen.getByRole('button', { name })

describe('AdminSidebar: what each role finds', () => {
  it('gives an admin the settings, the emulator and the listener while it is on', async () => {
    serveSettings({ listener_enabled: 'true' })
    mount()

    expect(
      await screen.findByRole('link', { name: 'NWC listener' })
    ).toHaveAttribute('href', '/admin/listener')
    expect(link('Card emulator')).toHaveAttribute('href', '/admin/emulator')
    expect(button('Settings')).toBeEnabled()
  })

  it('keeps them, and the notices, from everybody else', async () => {
    serveSettings({ listener_enabled: 'true', domain: '' })
    serveVersion(true)
    signInAs(Role.OPERATOR, { pubkey: PUBKEY })
    mount()

    // Swaps shows up once the settings were read.
    await screen.findByRole('link', { name: 'Swaps' })
    expect(link('NWC listener')).toBeNull()
    expect(link('Card emulator')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    expect(screen.queryByText('Set up domain')).toBeNull()
    expect(screen.queryByText('Update available')).toBeNull()
  })

  it('leaves the listener out while it is off', async () => {
    mount()
    await screen.findByRole('link', { name: 'Swaps' })
    expect(link('NWC listener')).toBeNull()
  })

  it('leads nowhere while the database is down', async () => {
    const versions = serveVersion(true)
    nav.pathname = '/admin/settings'
    mount({ disabled: true })

    expect(button('Home')).toBeDisabled()
    expect(button('Account')).toBeDisabled()
    expect(button('Card emulator')).toBeDisabled()
    expect(button('Settings')).toBeDisabled()
    expect(button('Open account menu')).toBeDisabled()
    expect(link('Wallet')).toBeNull()
    expect(versions).toHaveLength(0)
  })
})

describe('AdminSidebar: settings', () => {
  it('opens the settings with their tabs, and folds without leaving', async () => {
    const user = mount()
    expect(link('Branding')).toBeNull()

    await user.click(button('Settings'))
    expect(nav.router.push).toHaveBeenCalledExactlyOnceWith('/admin/settings')
    expect(link('Branding')).toHaveAttribute(
      'href',
      '/admin/settings?tab=branding'
    )

    await user.click(button('Settings'))
    expect(link('Branding')).toBeNull()
    expect(nav.router.push).toHaveBeenCalledOnce()
  })

  it.each([
    ['', 'Infrastructure'],
    ['tab=wallet', 'Wallet']
  ])('marks the open tab (%s)', (search, title) => {
    nav.pathname = '/admin/settings'
    nav.search = search
    mount()

    const marked = ['Infrastructure', 'Branding', 'Wallet'].filter(
      name => link(name)!.dataset.active === 'true'
    )
    expect(marked).toEqual([title])
  })

  it('scrolls to the tabs when they open below the fold', async () => {
    const scrollTo = vi
      .spyOn(HTMLElement.prototype, 'scrollTo')
      .mockImplementation(() => {})
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        // The nav ends at 600, its tabs at 700.
        const bottom = this.dataset.sidebar === 'content' ? 600 : 700
        return { bottom } as DOMRect
      }
    )
    const user = mount()
    scrollTo.mockClear()
    await user.click(button('Settings'))

    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 112 })
      )
    )
  })
})

describe('AdminSidebar: notices', () => {
  it('goes through the pending ones and back, and each leads to its place', async () => {
    serveSettings({ domain_verified: 'false' })
    serveVersion(true)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const user = mount()
    expect(await screen.findByText('Set up domain')).toBeVisible()
    await screen.findByRole('button', { name: 'Next sidebar message' })

    await user.click(button('Configure now'))
    expect(nav.router.push).toHaveBeenCalledWith(
      '/admin/settings?tab=infrastructure'
    )

    await user.click(button('Next sidebar message'))
    expect(
      screen.getByText('LaWallet 9.0.0 is ready to install.')
    ).toBeVisible()
    await user.click(button('View release'))
    expect(open).toHaveBeenCalledWith(RELEASE, '_blank', 'noopener,noreferrer')

    await user.click(button('Previous sidebar message'))
    expect(screen.getByText('Set up domain')).toBeVisible()
    // Backwards from the first one is the last one.
    await user.click(button('Previous sidebar message'))
    expect(screen.getByText('Update available')).toBeVisible()
  })

  it('has no arrows for a single one', async () => {
    serveVersion(true)
    mount()

    expect(await screen.findByText('Update available')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Next sidebar message' })
    ).toBeNull()
  })
})

describe('AdminSidebar: the account', () => {
  const menu = async () => {
    const logout = vi.fn()
    signInAs(Role.ADMIN, { pubkey: PUBKEY, loginMethod: 'bunker', logout })
    const user = mount()
    await user.click(button('Open account menu'))
    const choose = async (name: string) =>
      user.click(await screen.findByRole('menuitem', { name }))
    return { user, logout, choose }
  }

  it.each([
    ['extension', 'Extension'],
    ['nsec', 'Private key'],
    ['bunker', 'Bunker'],
    ['email', 'Email']
  ] as const)('says it signed in with %s', (loginMethod, label) => {
    signInAs(Role.USER, { pubkey: PUBKEY, loginMethod })
    mount()

    const profile = screen.getByRole('link', { name: 'View my profile' })
    expect(profile).toHaveAttribute('href', `/admin/users/${PUBKEY}`)
    expect(within(profile).getByText(label)).toBeVisible()
  })

  it('goes to the wallet', async () => {
    const { choose } = await menu()
    await choose('Switch to wallet view')
    expect(nav.router.push).toHaveBeenCalledWith('/wallet')
  })

  it('signs out', async () => {
    const { choose, logout } = await menu()
    await choose('Sign out')
    expect(logout).toHaveBeenCalledOnce()
  })

  it('copies the npub, and says so when the browser refuses', async () => {
    const { user, choose } = await menu()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    await choose('Copy npub')
    expect(writeText).toHaveBeenCalledWith(toNpub(PUBKEY))
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('npub copied')
    )

    writeText.mockRejectedValue(new Error('denied'))
    await user.click(button('Open account menu'))
    await choose('Copy npub')
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not copy')
    )
  })

  it('opens the release notes from the version', async () => {
    const user = mount()
    expect(screen.queryByRole('dialog', { name: 'Release notes' })).toBeNull()
    await user.click(button(/^LaWallet version/))
    expect(screen.getByRole('dialog', { name: 'Release notes' })).toBeVisible()
  })
})
