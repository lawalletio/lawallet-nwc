import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  signer: { getPublicKey: vi.fn() },
  replace: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: mocks.replace, back: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: {}, loading: false })
}))
// `createNsecSigner` stays real: the form must hand it a key it accepts.
vi.mock('@/lib/client/nostr-signer', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nostr-signer')>()),
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(async () => mocks.signer),
  createNostrConnectSigner: vi.fn(() => new Promise(() => {})),
  hasBrowserExtension: vi.fn(() => false)
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { NostrLoginMethods } from '@/components/wallet/onboarding/nostr-login-methods'

const SECRET_HEX = 'a'.repeat(64)

describe('wallet Nostr sign-in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.login.mockResolvedValue(undefined)
  })

  it('hands the key over to be stored, so a reload does not ask for it again', async () => {
    render(<NostrLoginMethods />)
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Private key (nsec or hex)'),
      ` ${SECRET_HEX} `
    )
    await user.click(screen.getByRole('button', { name: /sign in|log in/i }))

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    // Typed with a space on each side: validated and stored without them.
    expect(mocks.login.mock.calls[0]).toEqual([
      expect.objectContaining({ getPublicKey: expect.any(Function) }),
      'nsec',
      { secret: SECRET_HEX }
    ])
    expect(mocks.replace).toHaveBeenCalled()
  })

  it('hands a pasted bunker URL over to be stored', async () => {
    const bunkerUrl = `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    render(<NostrLoginMethods />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(screen.getByLabelText('Bunker URL'), bunkerUrl)
    await user.click(screen.getByRole('button', { name: /sign in|log in/i }))

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    expect(mocks.login.mock.calls[0]).toEqual([
      mocks.signer,
      'bunker',
      { secret: bunkerUrl }
    ])
  })
})
