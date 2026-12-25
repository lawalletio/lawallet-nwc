import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Complements proxy-pending-balance-card.test.tsx (amount, counts, a forward
// that completes): what the card says when a forward does not complete, and
// its load, error and in-flight states.
const mocks = vi.hoisted(() => ({
  balance: null as unknown,
  forwardingPending: false,
  refetch: vi.fn(),
  forwardPending: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/lib/client/hooks/use-wallet-addresses', () => ({
  useProxyPendingBalance: () => mocks.balance,
  useProxyPendingBalanceMutation: () => ({
    forwardPending: mocks.forwardPending,
    forwardingPending: mocks.forwardingPending,
    forwardPendingError: null
  })
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { ProxyPendingBalanceCard } from '@/components/wallet/proxy-pending-balance-card'

const PENDING = {
  pendingAmountMsats: '9950',
  pendingPaymentCount: 2,
  blockedPaymentCount: 0,
  inFlightPaymentCount: 0,
  oldestPendingAt: new Date(Date.now() - 60_000).toISOString(),
  destination: 'bob@example.com'
}

function setBalance(over: Record<string, unknown> = {}) {
  mocks.balance = {
    data: PENDING,
    loading: false,
    error: null,
    refetch: mocks.refetch,
    ...over
  }
}

function renderCard(configuredDestination: string | null = 'bob@example.com') {
  return render(
    <ProxyPendingBalanceCard
      username="proxy"
      configuredDestination={configuredDestination}
    />
  )
}

const forwardButton = () =>
  screen.getByRole('button', { name: 'Forward pending funds' })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.forwardingPending = false
  mocks.refetch.mockResolvedValue(undefined)
  setBalance()
})

describe('ProxyPendingBalanceCard forwarding outcome', () => {
  it('warns that forwarding still needs attention when no payment went through', async () => {
    mocks.forwardPending.mockResolvedValue({
      success: true,
      queued: 2,
      reconciliation: { claimed: 2, completed: 0, failed: 2 }
    })
    const user = userEvent.setup()
    renderCard()

    await user.click(forwardButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Forwarding still needs attention'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it('says forwarding started when the payments are still on their way', async () => {
    mocks.forwardPending.mockResolvedValue({
      success: true,
      queued: 2,
      reconciliation: { claimed: 2, completed: 0, failed: 0 }
    })
    const user = userEvent.setup()
    renderCard()

    await user.click(forwardButton())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith(
        'Pending forwarding started'
      )
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('reports forwarded payments even when others failed in the same run', async () => {
    mocks.forwardPending.mockResolvedValue({
      success: true,
      queued: 3,
      reconciliation: { claimed: 3, completed: 2, failed: 1 }
    })
    const user = userEvent.setup()
    renderCard()

    await user.click(forwardButton())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith(
        '2 pending payments forwarded'
      )
    )
  })

  it('shows why the request was refused and reloads the balance', async () => {
    mocks.forwardPending.mockRejectedValue(new Error('Proxy wallet is offline'))
    const user = userEvent.setup()
    renderCard()

    await user.click(forwardButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Proxy wallet is offline'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalledTimes(1))
  })

  it('falls back to a generic message when the failure carries no reason', async () => {
    mocks.forwardPending.mockRejectedValue('boom')
    const user = userEvent.setup()
    renderCard()

    await user.click(forwardButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Could not forward pending funds'
      )
    )
  })
})

describe('ProxyPendingBalanceCard states', () => {
  it('blocks a second forward while the first request is being sent', async () => {
    mocks.forwardingPending = true
    const user = userEvent.setup()
    renderCard()

    const button = screen.getByRole('button', {
      name: 'Pending funds are forwarding'
    })
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('Starting')
    await user.click(button)

    expect(mocks.forwardPending).not.toHaveBeenCalled()
  })

  it('blocks forwarding and refreshing while the balance reloads', () => {
    setBalance({ loading: true })

    renderCard()

    expect(forwardButton()).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Refresh pending balance' })
    ).toBeDisabled()
    // The last known amount stays on screen during the reload.
    expect(screen.getByText('9.95 sats')).toBeInTheDocument()
  })

  it('shows no amount before the first load answers', () => {
    setBalance({ data: null, loading: true })

    renderCard()

    expect(screen.queryByText(/sats/)).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Forward pending funds' })
    ).toBeNull()
    expect(screen.getByText('bob@example.com')).toBeInTheDocument()
  })

  it('says the pending balance is unavailable instead of showing a stale zero', () => {
    setBalance({ data: null, error: new Error('503') })

    renderCard()

    expect(screen.getByText('Pending balance unavailable')).toBeInTheDocument()
    expect(screen.queryByText('0 sats')).toBeNull()
  })

  it('says when no destination is configured', () => {
    setBalance({ data: { ...PENDING, destination: null } })

    renderCard(null)

    expect(screen.getByText('No destination configured')).toBeInTheDocument()
  })

  it('shows how long the oldest payment has been waiting', () => {
    renderCard()

    expect(screen.getByText(/^Oldest pending /)).toBeInTheDocument()
    expect(screen.queryByText('Configured destination')).toBeNull()
  })
})
