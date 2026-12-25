import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

const apiMock = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient: apiMock })
}))

import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import { CopyButton } from '@/components/ui/copy-button'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { CardWipeDialog } from '@/components/admin/card-wipe-dialog'
import { Bip353ValueCard } from '@/components/wallet/bip353-value-card'

// Each of these told the user "copied" whatever happened. A refused clipboard
// write must be said, and must not leave the "copied" state on screen.
describe('a refused clipboard write', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // `fireEvent`, not `userEvent`: the latter installs its own clipboard.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true
    })
  })

  it('is reported for the private key, which the user may not see again', async () => {
    render(<SecretKeyReveal nsec="nsec1secret" />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy private key' }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        'Copy failed — please reveal and write down the key'
      )
    )
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Copy private key' })
    ).toBeTruthy()
  })

  it('is reported by the copy button', async () => {
    render(<CopyButton value="abc" label="Payment hash" />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy payment hash' }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        'Could not copy payment hash'
      )
    )
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('is reported under a QR code', async () => {
    render(<QrDisplay value="lnbc1invoice" />)
    fireEvent.click(screen.getByRole('button', { name: /copy/i }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith('Copy failed')
    )
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /copy/i })).toBeTruthy()
  })

  it('is reported for a payment handle', async () => {
    render(
      <Bip353ValueCard
        id="sp"
        username="satoshi"
        domain="lawallet.io"
        current="sp1qexample"
        enabled
        isOwner
        intro=""
        inputLabel="Silent payment address"
        placeholder=""
        unavailable=""
        saving={false}
        onSave={vi.fn()}
        savedMessage=""
        removedMessage=""
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith('Could not copy')
    )
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('is reported for a card key in the reset dialog', async () => {
    apiMock.post.mockResolvedValue({ url: 'https://example.test/wipe' })
    apiMock.get.mockResolvedValue({
      k0: '00'.repeat(16),
      k1: '11'.repeat(16),
      k2: '22'.repeat(16),
      k3: '33'.repeat(16),
      k4: '44'.repeat(16),
      uid: '04aabbccddeeff'
    })
    render(
      <CardWipeDialog
        cardId="card-1"
        uid="04aabbccddeeff"
        open
        onOpenChange={vi.fn()}
        onConfirmDelete={vi.fn()}
        deleting={false}
      />
    )
    fireEvent.click(await screen.findByRole('button', { name: /reveal/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy K0' }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith('Could not copy')
    )
    expect(toastMock.success).not.toHaveBeenCalled()
  })
})
