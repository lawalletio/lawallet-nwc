import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  toastError: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => mocks.auth
}))
vi.mock('@/components/wallet/shared/nav-tabbar', () => ({
  NavTabbar: () => null
}))
vi.mock('@/components/wallet/settings/passkeys-section', () => ({
  PasskeysSection: () => null
}))
vi.mock('@/components/wallet/settings/card-recovery-section', () => ({
  CardRecoverySection: () => null
}))
vi.mock('@/components/oauth/connected-apps', () => ({
  ConnectedApps: () => null
}))
vi.mock('@/components/shared/secret-key-reveal', () => ({
  SecretKeyReveal: ({ nsec }: { nsec: string }) => <p>{nsec}</p>
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))
vi.mock('@/lib/client/passkey-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-api')>()),
  authenticateWithPasskey: vi.fn()
}))

import { SecurityScreen } from '@/components/wallet/settings/security-screen'
import { authenticateWithPasskey, PasskeyError } from '@/lib/client/passkey-api'
import { getPublicKeyFromPrivate, hexToNsec } from '@/lib/nostr'

const SECRET = 'a1'.repeat(32)
const OTHER = 'b2'.repeat(32)
const identity = (secretHex: string) => ({
  secretHex,
  nsec: hexToNsec(secretHex),
  pubkey: getPublicKeyFromPrivate(secretHex),
  credentialId: 'AQID'
})

function signedInWith(loginMethod: string, secret: string | null = SECRET) {
  mocks.auth = {
    status: 'authenticated',
    jwt: 'token',
    role: 'USER',
    // The account's primary key; the session may sign with a linked one.
    pubkey: 'c'.repeat(64),
    loginMethod,
    logout: vi.fn(),
    requestSigner: vi.fn(),
    signer: secret && {
      getPublicKey: async () => getPublicKeyFromPrivate(secret)
    }
  }
}

async function reveal() {
  render(<SecurityScreen />)
  await userEvent.click(
    screen.getByRole('button', { name: 'Reveal secret key' })
  )
}

beforeEach(() => {
  localStorage.clear()
  mocks.toastError.mockReset()
  vi.mocked(authenticateWithPasskey).mockReset()
})

describe('SecurityScreen secret key', () => {
  it('asks the passkey again when the session kept no secret', async () => {
    signedInWith('passkey')
    vi.mocked(authenticateWithPasskey).mockResolvedValue(identity(SECRET))
    await reveal()
    expect(await screen.findByText(hexToNsec(SECRET))).toBeInTheDocument()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('never shows the key of a passkey that opens another account', async () => {
    signedInWith('passkey')
    vi.mocked(authenticateWithPasskey).mockResolvedValue(identity(OTHER))
    await reveal()
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'That passkey opens a different account'
      )
    )
    expect(screen.queryByText(hexToNsec(OTHER))).not.toBeInTheDocument()
  })

  it('stays quiet when the prompt is closed and reports other failures', async () => {
    signedInWith('passkey')
    vi.mocked(authenticateWithPasskey).mockRejectedValueOnce(
      new PasskeyError('cancelled', 'closed')
    )
    await reveal()
    await waitFor(() => expect(authenticateWithPasskey).toHaveBeenCalled())
    expect(mocks.toastError).not.toHaveBeenCalled()
    vi.mocked(authenticateWithPasskey).mockRejectedValueOnce(
      new PasskeyError('unknown', 'Broken')
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Reveal secret key' })
    )
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
  })

  it('reads a stored secret without a passkey prompt', async () => {
    localStorage.setItem('lawallet-signer-secret', SECRET)
    signedInWith('passkey')
    await reveal()
    expect(await screen.findByText(hexToNsec(SECRET))).toBeInTheDocument()
    expect(authenticateWithPasskey).not.toHaveBeenCalled()
  })

  it.each([
    ['nsec', SECRET],
    ['passkey', null]
  ])('says so when a %s session has no key to show', async (method, secret) => {
    signedInWith(method, secret)
    await reveal()
    expect(mocks.toastError).toHaveBeenCalledWith(
      'No secret key is stored on this device'
    )
    expect(authenticateWithPasskey).not.toHaveBeenCalled()
  })
})
