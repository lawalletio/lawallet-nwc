import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'

const mocks = vi.hoisted(() => ({
  createNsecSigner: vi.fn(),
  hasBrowserExtension: vi.fn(() => false),
  login: vi.fn(),
  toastError: vi.fn()
}))

// Key parsing is the signer module's job; the dialog's contract is what it
// does with the signer the form hands back.
vi.mock('@/lib/client/nostr-signer', () => ({
  createNsecSigner: mocks.createNsecSigner,
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(),
  createNostrConnectSigner: vi.fn(),
  hasBrowserExtension: mocks.hasBrowserExtension
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

import { SignerUnlockDialog } from '@/components/admin/signer-unlock-dialog'
import en from '@/lib/client/i18n/en'

const SIGNER = { getPublicKey: vi.fn(), signEvent: vi.fn() } as NostrSigner

function renderDialog(open = true) {
  const onUnlock = vi.fn()
  const onCancel = vi.fn()
  render(
    <SignerUnlockDialog open={open} onUnlock={onUnlock} onCancel={onCancel} />
  )
  return { onUnlock, onCancel }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.createNsecSigner.mockReturnValue(SIGNER)
  mocks.hasBrowserExtension.mockReturnValue(false)
})

describe('SignerUnlockDialog', () => {
  it('is not shown until a signer is needed', () => {
    renderDialog(false)

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hands back a signer for the typed key without logging in again', async () => {
    const user = userEvent.setup()
    const { onUnlock, onCancel } = renderDialog()
    const dialog = within(screen.getByRole('dialog'))

    expect(
      dialog.getByRole('heading', { name: 'Unlock signer' })
    ).toBeInTheDocument()
    await user.type(
      dialog.getByPlaceholderText(en.auth.nsecPlaceholder),
      ' nsec1example '
    )
    await user.click(dialog.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(onUnlock).toHaveBeenCalledOnce())
    // The key is kept trimmed so the next reload can rebuild the signer.
    expect(onUnlock).toHaveBeenCalledWith(SIGNER, 'nsec', {
      secret: 'nsec1example'
    })
    // The session stays as it is: no NIP-98 → JWT exchange.
    expect(mocks.login).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('cannot be submitted without a key', () => {
    renderDialog()

    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled()
  })

  it('says why a bad key was refused and unlocks nothing', async () => {
    const user = userEvent.setup()
    mocks.createNsecSigner.mockImplementation(() => {
      throw new Error('Invalid private key')
    })
    const { onUnlock } = renderDialog()
    const dialog = within(screen.getByRole('dialog'))

    await user.type(
      dialog.getByPlaceholderText(en.auth.nsecPlaceholder),
      'not-a-key'
    )
    await user.click(dialog.getByRole('button', { name: 'Unlock' }))

    expect(await dialog.findByText('Invalid private key')).toBeInTheDocument()
    expect(mocks.toastError).toHaveBeenCalledWith('Invalid private key')
    expect(onUnlock).not.toHaveBeenCalled()
    // Still open, ready for a corrected key.
    expect(dialog.getByRole('button', { name: 'Unlock' })).toBeEnabled()
  })

  it('does not offer the browser extension, which would already have been restored', () => {
    mocks.hasBrowserExtension.mockReturnValue(true)
    renderDialog()
    const dialog = within(screen.getByRole('dialog'))

    expect(dialog.queryByText(en.auth.orContinueWith)).toBeNull()
    expect(dialog.queryByText(en.auth.withExtension)).toBeNull()
    expect(dialog.getByRole('tab', { name: 'Bunker' })).toBeInTheDocument()
  })

  it.each([
    ['pressing Escape', '{Escape}'],
    ['the close button', null]
  ])('cancels the request when dismissed by %s', async (_label, keys) => {
    const user = userEvent.setup()
    const { onUnlock, onCancel } = renderDialog()

    if (keys) await user.keyboard(keys)
    else await user.click(screen.getByRole('button', { name: 'Close' }))

    expect(onCancel).toHaveBeenCalledOnce()
    expect(onUnlock).not.toHaveBeenCalled()
  })
})
