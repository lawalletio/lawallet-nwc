import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)

// The landing sections and both dialogs have their own tests: here they are
// the buttons the page wires up and the props it hands over.
vi.mock('@/components/landing/landing-navbar', () => ({
  LandingNavbar: ({
    setupNeeded,
    onLoginClick
  }: {
    setupNeeded: boolean
    onLoginClick: () => void
  }) => (
    <button onClick={onLoginClick}>
      {setupNeeded ? 'Setup now' : 'Log in'}
    </button>
  )
}))
vi.mock('@/components/landing/hero-section', () => ({
  HeroSection: ({
    onClaim,
    onSetup,
    setupNeeded,
    domain,
    loading
  }: {
    onClaim: () => void
    onSetup: () => void
    setupNeeded: boolean
    domain: string
    loading: boolean
  }) => (
    <section aria-label="Hero" aria-busy={loading}>
      <button onClick={setupNeeded ? onSetup : onClaim}>
        {setupNeeded ? 'Set up' : 'Claim'} on {domain}
      </button>
    </section>
  )
}))
vi.mock('@/components/landing/cta-section', () => ({
  CtaSection: ({
    onClaim,
    onSetup,
    setupNeeded
  }: {
    onClaim: () => void
    onSetup: () => void
    setupNeeded: boolean
  }) => <button onClick={setupNeeded ? onSetup : onClaim}>Get started</button>
}))
vi.mock('@/components/landing/features-section', () => ({
  FeaturesSection: () => null
}))
vi.mock('@/components/landing/showcase-section', () => ({
  ShowcaseSection: () => null
}))
vi.mock('@/components/landing/domain-cta', () => ({ DomainCta: () => null }))
vi.mock('@/components/landing/footer', () => ({ Footer: () => null }))
vi.mock('@/components/landing/claim-dialog', () => ({
  ClaimDialog: ({
    open,
    domain,
    onOpenChange
  }: {
    open: boolean
    domain: string
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" aria-label={`Claim an address on ${domain}`}>
        <button onClick={() => onOpenChange(false)}>Close claim</button>
      </div>
    ) : null
}))
vi.mock('@/components/admin/login-modal', () => ({
  LoginModal: ({
    open,
    onOpenChange
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="Log in">
        <button onClick={() => onOpenChange(false)}>Close login</button>
      </div>
    ) : null
}))

import HomePage from '@/app/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

const SETTINGS = '/api/settings'

async function showLanding(settings: Record<string, unknown> = {}) {
  respond('get', SETTINGS, {
    domain: 'lacrypta.ar',
    hasRoot: true,
    ...settings
  })
  const view = render(<HomePage />)
  await waitFor(() =>
    expect(screen.getByRole('region', { name: 'Hero' })).toHaveAttribute(
      'aria-busy',
      'false'
    )
  )
  return view
}

/** Opens the login and lets the session of `role` appear, as a login does. */
async function logIn(
  view: ReturnType<typeof render>,
  role: Role,
  opener = 'Log in'
) {
  await userEvent.click(screen.getByRole('button', { name: opener }))
  await screen.findByRole('dialog', { name: 'Log in' })
  expect(nav.router.push).not.toHaveBeenCalled()
  signInAs(role)
  view.rerender(<HomePage />)
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  signInAs(null, { status: 'unauthenticated' })
})

describe('landing page', () => {
  describe('claiming an address', () => {
    it("opens the claim dialog on the community's domain, and lets it close", async () => {
      const user = userEvent.setup()
      await showLanding()
      expect(screen.queryByRole('dialog')).toBeNull()

      await user.click(
        screen.getByRole('button', { name: 'Claim on lacrypta.ar' })
      )
      const dialog = await screen.findByRole('dialog', {
        name: 'Claim an address on lacrypta.ar'
      })

      await user.click(
        within(dialog).getByRole('button', { name: 'Close claim' })
      )
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('opens the same dialog from the call to action at the bottom', async () => {
      await showLanding()

      await userEvent.click(screen.getByRole('button', { name: 'Get started' }))

      expect(
        await screen.findByRole('dialog', {
          name: 'Claim an address on lacrypta.ar'
        })
      ).toBeInTheDocument()
    })

    it('falls back to the host in the address bar when no domain is configured', async () => {
      await showLanding({ domain: '' })

      expect(
        screen.getByRole('button', {
          name: `Claim on ${window.location.hostname}`
        })
      ).toBeInTheDocument()
    })
  })

  describe('where a login from here leads', () => {
    it('takes a plain member to their wallet', async () => {
      await logIn(await showLanding(), Role.USER)

      expect(nav.router.push).toHaveBeenCalledExactlyOnceWith('/wallet')
      expect(screen.getByText('Opening wallet…')).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it.each([Role.ADMIN, Role.OPERATOR, Role.VIEWER])(
      'takes a %s to the dashboard',
      async role => {
        await logIn(await showLanding(), role)

        expect(nav.router.push).toHaveBeenCalledExactlyOnceWith('/admin')
        expect(screen.getByText('Opening dashboard…')).toBeInTheDocument()
      }
    )

    // The settings read before the login are dropped the moment the session
    // appears, so the page no longer knows that the setup is pending.
    it.fails(
      'takes whoever logs in to the dashboard while the instance still needs its setup',
      async () => {
        await logIn(
          await showLanding({ hasRoot: false }),
          Role.USER,
          'Setup now'
        )

        expect(nav.router.push).toHaveBeenCalledExactlyOnceWith('/admin')
      }
    )

    it.each(['Set up on lacrypta.ar', 'Get started'])(
      'opens the login from "%s" while the instance needs its setup',
      async name => {
        await showLanding({ hasRoot: false })

        await userEvent.click(screen.getByRole('button', { name }))

        expect(
          await screen.findByRole('dialog', { name: 'Log in' })
        ).toBeInTheDocument()
      }
    )

    it('stays on the landing page when the login is dismissed', async () => {
      const view = await showLanding()
      await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
      await userEvent.click(
        await screen.findByRole('button', { name: 'Close login' })
      )
      expect(screen.queryByRole('dialog')).toBeNull()

      signInAs(Role.USER)
      view.rerender(<HomePage />)

      expect(nav.router.push).not.toHaveBeenCalled()
    })

    it('leaves an already signed-in visitor on the landing page', async () => {
      signInAs(Role.USER)
      await showLanding()

      expect(nav.router.push).not.toHaveBeenCalled()
      expect(screen.queryByText(/^Opening/)).toBeNull()
    })
  })
})
