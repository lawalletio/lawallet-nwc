import type { Ref } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

// The encoder's chunk fails to download once; the retry stays pending until
// the test lets it through.
const encoder = vi.hoisted(() => {
  let arrive = () => {}
  const arrived = new Promise<void>(resolve => {
    arrive = resolve
  })
  return { failures: 1, arrived, arrive }
})
vi.mock('qrcode.react', async () => {
  if (encoder.failures-- > 0) throw new Error('Loading chunk failed')
  await encoder.arrived
  return {
    QRCodeSVG: ({ ref, value }: { ref: Ref<SVGSVGElement>; value: string }) => (
      <svg ref={ref} data-testid="qr" data-value={value} />
    )
  }
})

const apiClient = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient })
}))

import { CardActivationDialog } from '@/components/admin/card-activation-dialog'

const URL = 'https://example.test/wallet/activate/token-1'

it('enables Print only once the QR is drawn', async () => {
  // React logs the error the QR's boundary catches.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  apiClient.post.mockResolvedValue({
    tokenId: 'token-1',
    qrPayload: URL,
    qrKind: 'ONE_TIME',
    expiresAt: null
  })
  const write = vi.fn()
  const open = vi
    .spyOn(window, 'open')
    .mockReturnValue({ document: { write, close: vi.fn() } } as never)

  render(<CardActivationDialog cardId="card-1" open onOpenChange={() => {}} />)
  const print = () => screen.getByRole('button', { name: 'Print' })

  // The encoder failed: the link can be copied, but there is no QR to print.
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled()
  expect(print()).toBeDisabled()

  // Retrying: the encoder is still on its way.
  await userEvent.click(retry)
  expect(screen.getByRole('status', { name: 'Loading…' })).toBeInTheDocument()
  expect(print()).toBeDisabled()

  encoder.arrive()
  await screen.findByTestId('qr')
  expect(print()).toBeEnabled()

  await userEvent.click(print())
  expect(open).toHaveBeenCalledOnce()
  expect(write.mock.calls[0][0]).toContain(`data-value="${URL}"`)
})
