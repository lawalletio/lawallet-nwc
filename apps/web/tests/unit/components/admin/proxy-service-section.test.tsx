import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const apiClient = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn()
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient })
}))

import { ProxyServiceSection } from '@/components/admin/settings/proxy-service-section'

function showPayment(status: string) {
  apiClient.get.mockImplementation(async (url: string) =>
    url.endsWith('/payments')
      ? {
          payments: [
            {
              id: 'pay-1',
              username: 'alice',
              destination: 'bob@destination.example',
              status,
              grossAmountMsats: '100000',
              serviceFeeMsats: '500',
              destinationAmountMsats: '99500',
              routingFeeMsats: null,
              nextRetryAt: new Date().toISOString(),
              lastError: null,
              currentAttempt: null,
              attemptCount: 0
            }
          ]
        }
      : { feeBps: 50, outstandingPayments: 0, balanceMsats: null }
  )
  render(<ProxyServiceSection />)
  return screen.findByRole('button', { name: 'Retry' })
}

describe('retrying a proxy payment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiClient.post.mockResolvedValue({})
  })

  it('warns about a manual refund before retrying an expired one', async () => {
    await userEvent.click(await showPayment('EXPIRED'))

    expect(screen.getByRole('alertdialog').textContent).toMatch(
      /already refunded .* by hand/
    )
    expect(apiClient.post).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Retry payment' }))
    expect(apiClient.post).toHaveBeenCalledExactlyOnceWith(
      '/api/settings/lud16-proxy/payments/pay-1/retry'
    )
  })

  it('does nothing when the confirmation is cancelled', async () => {
    await userEvent.click(await showPayment('EXPIRED'))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(apiClient.post).not.toHaveBeenCalled()
  })

  it('retries an open one at once', async () => {
    await userEvent.click(await showPayment('BLOCKED'))

    expect(apiClient.post).toHaveBeenCalledOnce()
  })
})
