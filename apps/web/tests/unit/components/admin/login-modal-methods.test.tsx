import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nip19 } from 'nostr-tools'
import { getPublicKey } from 'nostr-tools/pure'
import { respond, resetHarness } from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  passkeySupported: true,
  toastError: vi.fn()
}))

vi.mock('@/components/admin/auth-context', async () => {
  const harness = await import('@/tests/helpers/client-hooks')
  return { useAuth: () => ({ ...harness.auth, login: mocks.login }) }
})
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@/lib/client/passkey-api', () => ({
  isPasskeySupported: () => mocks.passkeySupported
}))
// Each method's own form has its own tests: here, what the window hands it.
vi.mock('@/components/shared/email-login-form', () => ({
  EmailLoginForm: ({
    context,
    onSentChange
  }: {
    context: string
    onSentChange: (sent: boolean) => void
  }) => (
    <button onClick={() => onSentChange(true)}>Send the {context} link</button>
  )
}))
vi.mock('@/components/shared/passkey-login-button', () => ({
  PasskeyLoginButton: ({ mode, label }: { mode: string; label?: string }) => (
    <button data-mode={mode}>{label ?? 'Continue with a passkey'}</button>
  )
}))

import { LoginModal } from '@/components/admin/login-modal'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const method = (name: RegExp) => screen.queryByRole('button', { name })
const EXTENSION = /^Extension/
const EMAIL = /^Email/
const NOSTR = /^Nostr/
const PASSKEY = /^Passkey/

const extension = { getPublicKey: vi.fn(), signEvent: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  resetHarness()
  clearApiCache()
  mocks.passkeySupported = true
  mocks.login.mockReset().mockResolvedValue(undefined)
  respond('get', '/api/settings', { email_login_enabled: 'true' })
})

afterEach(() => {
  delete (window as { nostr?: unknown }).nostr
  vi.useRealTimers()
})

describe('sign-in window: the methods it offers', () => {
  it('offers email only when the instance has it on', async () => {
    const { unmount } = render(<LoginModal open />)
    expect(await screen.findByRole('button', { name: EMAIL })).toBeVisible()
    unmount()

    clearApiCache()
    const reads = respond('get', '/api/settings', {
      email_login_enabled: 'false'
    })
    render(<LoginModal open />)
    await waitFor(() => expect(reads).toHaveLength(1))
    expect(method(NOSTR)).toBeVisible()
    expect(method(EMAIL)).toBeNull()
  })

  it('offers a passkey only where the browser has them', () => {
    const { unmount } = render(<LoginModal open />)
    expect(method(PASSKEY)).toBeVisible()
    unmount()

    mocks.passkeySupported = false
    render(<LoginModal open />)
    expect(method(PASSKEY)).toBeNull()
  })

  it('adds the extension when it shows up after the page, but stops looking in the end', () => {
    vi.useFakeTimers()
    const { unmount } = render(<LoginModal open />)
    expect(method(EXTENSION)).toBeNull()

    ;(window as { nostr?: unknown }).nostr = extension
    act(() => void vi.advanceTimersByTime(500))
    expect(method(EXTENSION)).toBeVisible()
    unmount()

    delete (window as { nostr?: unknown }).nostr
    render(<LoginModal open />)
    act(() => void vi.advanceTimersByTime(5_500))
    ;(window as { nostr?: unknown }).nostr = extension
    act(() => void vi.advanceTimersByTime(5_000))
    expect(method(EXTENSION)).toBeNull()
  })
})

describe('sign-in window: with the extension', () => {
  beforeEach(() => {
    ;(window as { nostr?: unknown }).nostr = extension
  })

  it('signs in from the first screen, once', async () => {
    const user = userEvent.setup()
    let settle!: () => void
    mocks.login.mockReturnValue(new Promise<void>(done => (settle = done)))
    render(<LoginModal open />)

    await user.click(method(EXTENSION)!)

    expect(mocks.login).toHaveBeenCalledWith(expect.anything(), 'extension')
    expect(method(EXTENSION)).toBeDisabled()
    expect(method(EXTENSION)).toHaveTextContent('Connecting…')
    await act(async () => settle())
    expect(method(EXTENSION)).toBeEnabled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('says why the extension did not sign in, and can be tried again', async () => {
    const user = userEvent.setup()
    mocks.login.mockRejectedValue(new Error('User rejected'))
    render(<LoginModal open />)

    await user.click(method(EXTENSION)!)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('User rejected')
    )
    expect(method(EXTENSION)).toBeEnabled()
  })
})

describe('sign-in window: moving between screens', () => {
  it('goes to a method and back to the list', async () => {
    const user = userEvent.setup()
    render(<LoginModal open />)
    expect(method(/^Back$/)).toBeNull()

    await user.click(method(PASSKEY)!)
    expect(
      screen.getByRole('button', { name: 'Continue with a passkey' })
    ).toHaveAttribute('data-mode', 'authenticate')
    expect(
      screen.getByRole('button', { name: 'Create a passkey account' })
    ).toHaveAttribute('data-mode', 'register')

    await user.click(method(/^Back$/)!)
    expect(method(NOSTR)).toBeVisible()
  })

  it('asks for an admin link by email, and drops the hint once it was sent', async () => {
    const user = userEvent.setup()
    render(<LoginModal open />)
    await user.click(await screen.findByRole('button', { name: EMAIL }))
    const hint = screen.getByText(/We'll email you a sign-in link/)
    expect(hint).not.toHaveClass('sr-only')

    await user.click(
      screen.getByRole('button', { name: 'Send the admin link' })
    )
    expect(hint).toHaveClass('sr-only')
  })

  it('starts over when it is opened again', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const { rerender } = render(<LoginModal open onOpenChange={onOpenChange} />)
    await user.click(method(PASSKEY)!)

    rerender(<LoginModal open={false} onOpenChange={onOpenChange} />)
    rerender(<LoginModal open onOpenChange={onOpenChange} />)

    expect(method(NOSTR)).toBeVisible()
  })

  it('closes with Escape only where the page behind can be used signed out', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<LoginModal open />)
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeVisible()
    unmount()

    const onOpenChange = vi.fn()
    render(<LoginModal open onOpenChange={onOpenChange} />)
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('sign-in window: a new Nostr key', () => {
  async function create() {
    const user = userEvent.setup()
    render(<LoginModal open />)
    await user.click(method(NOSTR)!)
    await user.click(screen.getByRole('button', { name: 'Generate a new key' }))
    return user
  }
  const proceed = () => screen.getByRole('button', { name: 'Continue' })

  it('waits until the key is saved, then signs in with that key and keeps it', async () => {
    const user = await create()
    expect(proceed()).toBeDisabled()

    await user.click(screen.getByRole('checkbox'))
    await user.click(proceed())

    const [signer, kind, stored] = mocks.login.mock.calls[0]
    expect(kind).toBe('nsec')
    const secret = nip19.decode(stored.secret).data as unknown as Uint8Array
    expect(await signer.getPublicKey()).toBe(getPublicKey(secret))
  })

  it('shows why the account was not created and lets the same key be tried again', async () => {
    mocks.login.mockRejectedValueOnce(new Error('Server unavailable'))
    const user = await create()
    await user.click(screen.getByRole('checkbox'))

    await user.click(proceed())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Server unavailable'
    )

    await user.click(proceed())
    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).toBeNull()
    const [first, second] = mocks.login.mock.calls.map(call => call[2].secret)
    expect(second).toBe(first)
  })
})
