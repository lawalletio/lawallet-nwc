import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

// The real renderer draws an SVG nobody can read back. This stand-in exposes
// what the code would carry, which is what a scanner sees.
vi.mock('@/components/wallet/shared/qr-code-lazy', () => ({
  default: ({
    value,
    level,
    imageSettings
  }: {
    value: string
    level: string
    imageSettings?: { src: string; width: number }
  }) => (
    <img
      alt="QR code"
      data-payload={value}
      data-level={level}
      data-logo={
        imageSettings ? `${imageSettings.src}@${imageSettings.width}` : ''
      }
    />
  )
}))

import { QrDisplay } from '@/components/wallet/shared/qr-display'

const INVOICE = 'lnbc210n1pexample'

/** Call after userEvent.setup(), which installs the clipboard spied on here. */
function clipboard() {
  return vi.spyOn(navigator.clipboard, 'writeText')
}

function shareSheet(share: (data: ShareData) => Promise<void>) {
  Object.defineProperty(navigator, 'share', {
    value: vi.fn(share),
    configurable: true
  })
  return navigator.share as ReturnType<typeof vi.fn>
}

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'share')
  vi.restoreAllMocks()
})

describe('QrDisplay · the code', () => {
  it('encodes the value as given, with its caption underneath', async () => {
    render(<QrDisplay value={INVOICE} caption="lnbc210n…mple" />)

    const qr = await screen.findByRole('img', { name: 'QR code' })
    expect(qr).toHaveAttribute('data-payload', INVOICE)
    expect(qr).toHaveAttribute('data-level', 'M')
    expect(qr).toHaveAttribute('data-logo', '')
    expect(screen.getByText('lnbc210n…mple')).toBeInTheDocument()
  })

  it('upper-cases the payload for a denser code when asked', async () => {
    render(<QrDisplay value={INVOICE} uppercasePayload />)

    expect(await screen.findByRole('img', { name: 'QR code' })).toHaveAttribute(
      'data-payload',
      INVOICE.toUpperCase()
    )
  })

  it('raises error correction when a picture covers the middle of the code', async () => {
    render(<QrDisplay value={INVOICE} size={200} centerImage="/avatar.png" />)

    const qr = await screen.findByRole('img', { name: 'QR code' })
    expect(qr).toHaveAttribute('data-level', 'H')
    // 22% of the code's side.
    expect(qr).toHaveAttribute('data-logo', '/avatar.png@44')
  })

  it('draws whatever is laid over the code', async () => {
    render(<QrDisplay value={INVOICE} overlay={<p>Paid +21 sats</p>} />)

    expect(screen.getByText('Paid +21 sats')).toBeInTheDocument()
  })
})

describe('QrDisplay · copying and sharing', () => {
  it('copies the original value, not the upper-cased one, and confirms it', async () => {
    const user = userEvent.setup()
    const writeText = clipboard()
    render(<QrDisplay value={INVOICE} uppercasePayload />)

    await user.click(screen.getByRole('button', { name: 'Copy' }))

    expect(writeText).toHaveBeenCalledWith(INVOICE)
    expect(
      await screen.findByRole('button', { name: 'Copied' })
    ).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Copied')
    // The confirmation is temporary.
    await waitFor(
      () =>
        expect(
          screen.getByRole('button', { name: 'Copy' })
        ).toBeInTheDocument(),
      { timeout: 3000 }
    )
  })

  it('says so when the browser refuses to copy', async () => {
    const user = userEvent.setup()
    clipboard().mockRejectedValue(new Error('denied'))
    render(<QrDisplay value={INVOICE} />)

    await user.click(screen.getByRole('button', { name: 'Copy' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed'))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
  })

  it('offers no share button where the device cannot share', () => {
    render(<QrDisplay value={INVOICE} />)

    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
  })

  it('hands the value to the device’s share sheet', async () => {
    const user = userEvent.setup()
    const writeText = clipboard()
    const share = shareSheet(async () => undefined)
    render(<QrDisplay value={INVOICE} />)

    await user.click(screen.getByRole('button', { name: 'Share' }))

    expect(share).toHaveBeenCalledWith({ text: INVOICE })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('stays quiet when the user closes the share sheet', async () => {
    const user = userEvent.setup()
    shareSheet(async () => {
      throw new DOMException('Share canceled', 'AbortError')
    })
    render(<QrDisplay value={INVOICE} />)

    await user.click(screen.getByRole('button', { name: 'Share' }))

    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('copies instead when the share sheet is there in name only', async () => {
    const user = userEvent.setup()
    const writeText = clipboard()
    Object.defineProperty(navigator, 'share', {
      value: undefined,
      configurable: true
    })
    render(<QrDisplay value={INVOICE} />)

    await user.click(screen.getByRole('button', { name: 'Share' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(INVOICE))
    expect(toast.success).toHaveBeenCalledWith('Copied')
  })
})
