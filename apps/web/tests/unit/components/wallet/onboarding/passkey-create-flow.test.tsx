import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getPublicKey } from 'nostr-tools'
import { hexToBytes } from 'nostr-tools/utils'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  login: vi.fn(),
  toastError: vi.fn(),
  settings: undefined as { community_name?: string } | undefined
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: mocks.settings, loading: false })
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

vi.mock('@/lib/client/passkey-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-api')>()),
  registerPasskeyAccount: vi.fn()
}))

import { PasskeyCreateFlow } from '@/components/wallet/onboarding/passkey-create-flow'
import { PasskeyError, registerPasskeyAccount } from '@/lib/client/passkey-api'
import {
  clearPendingActivation,
  rememberPendingActivation
} from '@/lib/client/pending-activation'

const SECRET_HEX = 'a'.repeat(64)
type Registered = Awaited<ReturnType<typeof registerPasskeyAccount>>
const IDENTITY = { secretHex: SECRET_HEX } as Registered
const CANCELLED = 'Passkey prompt was closed or timed out — try again'

const submit = () => screen.getByRole('button', { name: 'Create my account' })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.settings = { community_name: 'Sats Club' }
  mocks.login.mockResolvedValue(undefined)
  vi.mocked(registerPasskeyAccount).mockResolvedValue(IDENTITY)
  clearPendingActivation()
})

describe('PasskeyCreateFlow', () => {
  it('names the community the passkey is created for', () => {
    render(<PasskeyCreateFlow />)
    expect(
      screen.getByText(/Your device creates a passkey for Sats Club —/)
    ).toBeInTheDocument()
  })

  it('leaves the community out of the lead when it has no name', () => {
    mocks.settings = undefined
    render(<PasskeyCreateFlow />)
    expect(
      screen.getByText(/Your device creates a passkey — Face ID/)
    ).toBeInTheDocument()
  })

  it('signs in with the key derived from the new passkey and opens the welcome', async () => {
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/welcome')
    )
    expect(registerPasskeyAccount).toHaveBeenCalledTimes(1)
    expect(mocks.login).toHaveBeenCalledWith(expect.anything(), 'passkey', {
      secret: SECRET_HEX
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await mocks.login.mock.calls[0][0].getPublicKey()).toBe(
      getPublicKey(hexToBytes(SECRET_HEX))
    )
  })

  it('returns to the card being activated instead of the welcome', async () => {
    rememberPendingActivation('token-123')
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/activate/token-123')
    )
  })

  it('cannot be submitted twice while the device prompt is open', async () => {
    const ceremony = deferred<Registered>()
    vi.mocked(registerPasskeyAccount).mockReturnValue(ceremony.promise)
    const user = userEvent.setup()
    render(<PasskeyCreateFlow />)

    await user.click(submit())

    const waiting = screen.getByRole('button', {
      name: 'Waiting for your device…'
    })
    expect(waiting).toBeDisabled()
    await user.click(waiting)
    expect(registerPasskeyAccount).toHaveBeenCalledTimes(1)

    ceremony.resolve(IDENTITY)
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled())
  })

  it('asks to try again, quietly, when the device prompt is dismissed', async () => {
    vi.mocked(registerPasskeyAccount).mockRejectedValue(
      new DOMException('closed', 'NotAllowedError')
    )
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    expect(await screen.findByRole('alert')).toHaveTextContent(CANCELLED)
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.login).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(submit()).toBeEnabled()
  })

  it('says so when this device already holds a passkey', async () => {
    vi.mocked(registerPasskeyAccount).mockRejectedValue(
      new DOMException('exists', 'InvalidStateError')
    )
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    const message = 'This device already has a passkey for this account'
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(mocks.toastError).toHaveBeenCalledWith(message)
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("shows the server's own words when it refuses the registration", async () => {
    const refused = new PasskeyError('unknown', 'Signups are closed')
    refused.fromServer = true
    vi.mocked(registerPasskeyAccount).mockRejectedValue(refused)
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Signups are closed'
    )
    expect(mocks.toastError).toHaveBeenCalledWith('Signups are closed')
  })

  it('does not enter the wallet when the session cannot be opened', async () => {
    mocks.login.mockRejectedValue(new Error('Session exchange failed'))
    render(<PasskeyCreateFlow />)

    await userEvent.click(submit())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Session exchange failed'
    )
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(submit()).toBeEnabled()
  })

  it('clears the previous error on a new attempt', async () => {
    vi.mocked(registerPasskeyAccount).mockRejectedValueOnce(
      new DOMException('closed', 'NotAllowedError')
    )
    const user = userEvent.setup()
    render(<PasskeyCreateFlow />)

    await user.click(submit())
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    await user.click(submit())
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('goes back to the sign-up choice', async () => {
    render(<PasskeyCreateFlow />)
    await userEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(mocks.push).toHaveBeenCalledWith('/wallet/signup')
  })
})
