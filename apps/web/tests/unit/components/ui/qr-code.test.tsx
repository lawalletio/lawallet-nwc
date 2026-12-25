import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

// The encoder's chunk fails to download once, then loads.
const encoder = vi.hoisted(() => ({ failures: 1 }))
vi.mock('qrcode.react', async () => {
  if (encoder.failures-- > 0) throw new Error('Loading chunk failed')
  return {
    QRCodeSVG: ({ value }: { value: string }) => (
      <svg data-testid="qr" data-value={value} />
    )
  }
})

import { QRCodeSVG } from '@/components/ui/qr-code'

it('shows the payload as text when the encoder fails, and draws the QR on retry', async () => {
  // React logs the error the boundary catches.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<QRCodeSVG value="lnbc1invoice" size={200} />)

  // Loading: a labelled spinner in a box of the QR's size.
  const loading = screen.getByRole('status', { name: 'Loading…' })
  expect(loading.style.width).toBe('200px')
  expect(loading.style.height).toBe('200px')
  expect(loading.querySelector('svg')).not.toBeNull()

  const payload = await screen.findByText('lnbc1invoice')
  expect(payload.parentElement!.style.width).toBe('200px')
  expect(screen.queryByTestId('qr')).toBeNull()

  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

  const qr = await screen.findByTestId('qr')
  expect(qr.getAttribute('data-value')).toBe('lnbc1invoice')
  expect(screen.queryByText('lnbc1invoice')).toBeNull()
})
