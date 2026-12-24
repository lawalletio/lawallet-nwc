import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  signer: { getPublicKey: vi.fn() },
  trackEvent: vi.fn(),
  isMobile: false,
  onBusy: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: {}, loading: false })
}))
vi.mock('@/lib/client/nostr-signer', () => ({
  createNsecSigner: vi.fn(() => mocks.signer),
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(),
  createNostrConnectSigner: vi.fn(() => new Promise(() => {})),
  hasBrowserExtension: vi.fn(() => false)
}))
vi.mock('@/components/ui/use-mobile', () => ({
  useIsMobile: () => mocks.isMobile
}))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { LoginStepContent } from '@/components/admin/login-modal'
import {
  createBunkerSigner,
  createNostrConnectSigner
} from '@/lib/client/nostr-signer'
import { AnalyticsEvent } from '@/lib/analytics/events'

const SECRET_HEX = 'a'.repeat(64)

function renderNostrStep() {
  render(
    <LoginStepContent
      step="nostr"
      onStepChange={vi.fn()}
      bunkerBusy={false}
      onBunkerBusyChange={mocks.onBusy}
      emailContext="admin"
    />
  )
}

async function submitKey() {
  const user = userEvent.setup()
  await user.type(screen.getByPlaceholderText(/nsec/i), SECRET_HEX)
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
}

describe('admin login modal, Nostr step', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.login.mockResolvedValue(undefined)
    mocks.isMobile = false
  })

  it('signs in with the key and does not hand it over to be stored', async () => {
    renderNostrStep()
    await submitKey()

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    // Exactly two arguments: a third would be the credentials the auth
    // provider writes to localStorage.
    expect(mocks.login.mock.calls[0]).toEqual([mocks.signer, 'nsec'])
    expect(mocks.trackEvent).toHaveBeenCalledWith(
      AnalyticsEvent.LOGIN_STARTED,
      { method: 'nsec' }
    )
  })

  it('reports a failed sign-in and shows its message', async () => {
    mocks.login.mockRejectedValue(new Error('Not allowed'))
    renderNostrStep()
    await submitKey()

    expect(await screen.findByText('Not allowed')).toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'nsec'
    })
  })

  it('still offers to generate a new key', () => {
    renderNostrStep()
    expect(
      screen.getByRole('button', { name: /generate a new key/i })
    ).toBeInTheDocument()
  })

  it('on a phone, links the pairing URI to the signer app and signs in once it answers', async () => {
    mocks.isMobile = true
    let paired: (signer: unknown) => void = () => {}
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(resolve => {
        paired = resolve
      }) as never
    })
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))

    const link = await screen.findByRole('link', { name: /log in with amber/i })
    expect(link).toHaveAttribute('href', 'nostrconnect://pairing')

    paired(mocks.signer)
    await waitFor(() =>
      expect(mocks.login.mock.calls[0]).toEqual([mocks.signer, 'bunker'])
    )
    expect(mocks.onBusy).toHaveBeenCalledWith(true)
  })

  it('on a desktop, shows the QR without the signer-app link', async () => {
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(() => {}) as never
    })
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))

    expect(await screen.findByText(/nsec\.app/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /amber/i })).toBeNull()
  })

  it('signs in with a pasted bunker URL without handing it over to be stored', async () => {
    const bunkerUrl = `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    vi.mocked(createBunkerSigner).mockResolvedValue(mocks.signer as never)
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(screen.getByPlaceholderText(/bunker:\/\//i), bunkerUrl)
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    expect(mocks.login.mock.calls[0]).toEqual([mocks.signer, 'bunker'])
    expect(createBunkerSigner).toHaveBeenCalledWith(bunkerUrl, {
      timeout: 30_000
    })
  })
})
