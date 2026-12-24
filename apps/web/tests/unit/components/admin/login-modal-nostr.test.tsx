import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  signer: { getPublicKey: vi.fn() },
  trackEvent: vi.fn()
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
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { LoginStepContent } from '@/components/admin/login-modal'
import { AnalyticsEvent } from '@/lib/analytics/events'

const SECRET_HEX = 'a'.repeat(64)

function renderNostrStep() {
  render(
    <LoginStepContent
      step="nostr"
      onStepChange={vi.fn()}
      bunkerBusy={false}
      onBunkerBusyChange={vi.fn()}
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
})
