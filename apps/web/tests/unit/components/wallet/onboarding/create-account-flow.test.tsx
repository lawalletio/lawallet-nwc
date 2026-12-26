import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getPublicKey, nip19 } from 'nostr-tools'
import type { NostrSigner } from '@nostrify/nostrify'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  login: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { community_name: 'Sats Club' }, loading: false })
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

import { CreateAccountFlow } from '@/components/wallet/onboarding/create-account-flow'
import {
  clearPendingActivation,
  rememberPendingActivation
} from '@/lib/client/pending-activation'

const continueButton = () => screen.getByRole('button', { name: 'Continue' })
const savedIt = () => screen.getByRole('checkbox')
const shownKey = () => screen.getByText(/^nsec1[a-z0-9]+$/).textContent ?? ''

/** The key is hidden until asked for. */
async function revealKey(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Reveal private key' }))
  return shownKey()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.login.mockResolvedValue(undefined)
  clearPendingActivation()
})

describe('CreateAccountFlow', () => {
  it('does not continue until the user confirms the key is saved', async () => {
    const user = userEvent.setup()
    render(<CreateAccountFlow />)

    expect(
      screen.getByRole('heading', { name: 'Save your key.' })
    ).toBeInTheDocument()
    expect(continueButton()).toBeDisabled()

    await user.click(savedIt())
    expect(continueButton()).toBeEnabled()

    await user.click(savedIt())
    expect(continueButton()).toBeDisabled()
    expect(mocks.login).not.toHaveBeenCalled()
  })

  it('signs in with the very key it showed, then opens the welcome', async () => {
    const user = userEvent.setup()
    render(<CreateAccountFlow />)
    const nsec = await revealKey(user)

    await user.click(savedIt())
    await user.click(continueButton())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/welcome')
    )
    expect(mocks.login).toHaveBeenCalledTimes(1)
    const [signer, method, credentials] = mocks.login.mock.calls[0] as [
      NostrSigner,
      string,
      { secret: string }
    ]
    expect(method).toBe('nsec')
    expect(credentials).toEqual({ secret: nsec })
    const decoded = nip19.decode(nsec)
    expect(decoded.type).toBe('nsec')
    expect(await signer.getPublicKey()).toBe(
      getPublicKey(decoded.data as Uint8Array)
    )
  })

  it('keeps the key out of the page until the user asks to see it', async () => {
    const user = userEvent.setup()
    const { container } = render(<CreateAccountFlow />)

    expect(container.innerHTML).not.toContain('nsec1')

    expect(await revealKey(user)).toMatch(/^nsec1/)
  })

  it('keeps the same key for the whole visit', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<CreateAccountFlow />)
    const nsec = await revealKey(user)

    await user.click(savedIt())
    rerender(<CreateAccountFlow />)

    expect(shownKey()).toBe(nsec)
  })

  it('returns to the card being activated instead of the welcome', async () => {
    rememberPendingActivation('token-123')
    const user = userEvent.setup()
    render(<CreateAccountFlow />)

    await user.click(savedIt())
    await user.click(continueButton())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/activate/token-123')
    )
  })

  it('locks the form while the account is being created', async () => {
    const session = deferred<void>()
    mocks.login.mockReturnValue(session.promise)
    const user = userEvent.setup()
    render(<CreateAccountFlow />)

    await user.click(savedIt())
    await user.click(continueButton())

    const creating = screen.getByRole('button', { name: 'Creating account...' })
    expect(creating).toBeDisabled()
    expect(savedIt()).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Copy private key' })
    ).toBeDisabled()
    await user.click(creating)
    expect(mocks.login).toHaveBeenCalledTimes(1)

    session.resolve()
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled())
  })

  it('shows why the account could not be created and lets the user retry with the same key', async () => {
    mocks.login.mockRejectedValueOnce(new Error('Signups are closed'))
    const user = userEvent.setup()
    render(<CreateAccountFlow />)
    const nsec = await revealKey(user)

    await user.click(savedIt())
    await user.click(continueButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Signups are closed'
    )
    expect(mocks.toastError).toHaveBeenCalledWith('Signups are closed')
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(shownKey()).toBe(nsec)

    await user.click(continueButton())
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/welcome')
    )
    expect(mocks.login).toHaveBeenLastCalledWith(expect.anything(), 'nsec', {
      secret: nsec
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('falls back to a generic message for a failure without one', async () => {
    mocks.login.mockRejectedValue('nope')
    const user = userEvent.setup()
    render(<CreateAccountFlow />)

    await user.click(savedIt())
    await user.click(continueButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Failed to create account'
    )
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})
