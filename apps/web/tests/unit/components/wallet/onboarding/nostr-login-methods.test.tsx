import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  signer: { getPublicKey: vi.fn(), close: vi.fn() },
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

import { createNostrConnectSigner } from '@/lib/client/nostr-signer'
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
      { secret: bunkerUrl },
      expect.any(Function)
    ])
  })

  it('goes nowhere when the screen was left before the signer approved', async () => {
    const stored = vi.fn()
    let approve = () => {}
    mocks.login.mockImplementation(
      async (_signer, _method, credentials, proceed: () => void) => {
        await new Promise<void>(resolve => {
          approve = resolve
        })
        proceed()
        stored(credentials)
      }
    )
    const { unmount } = render(<NostrLoginMethods />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(
      screen.getByLabelText('Bunker URL'),
      `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    )
    await user.click(screen.getByRole('button', { name: /sign in|log in/i }))
    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))

    unmount()
    await act(async () => approve())

    expect(mocks.signer.close).toHaveBeenCalledTimes(1)
    expect(stored).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('keeps the QR connection when the screen renders again', async () => {
    const { rerender } = render(<NostrLoginMethods />)
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))
    await waitFor(() =>
      expect(createNostrConnectSigner).toHaveBeenCalledTimes(1)
    )
    const { signal } = vi.mocked(createNostrConnectSigner).mock.calls[0][0]

    // A new `onSuccess` every time.
    rerender(<NostrLoginMethods />)
    await act(() => new Promise(resolve => requestAnimationFrame(resolve)))

    expect(signal!.aborted).toBe(false)
    expect(createNostrConnectSigner).toHaveBeenCalledTimes(1)
  })
})
