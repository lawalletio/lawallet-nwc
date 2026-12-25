import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { SwapTracker } from '@/components/admin/swaps/swap-tracker'
import type { Swap } from '@/components/admin/swaps/swap-shared'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const PATH = '/api/wallet/swaps/swap-1'
const HOUR = 3600_000
const at = (ms: number) => new Date(Date.now() + ms).toISOString()

/** An unpaid Wapu order to be paid in USDT, still inside its deadline. */
const order = (over: Partial<Swap> = {}): Swap => ({
  id: 'swap-1',
  provider: 'wapu',
  externalId: 'dep-1',
  destination: 'mi.alias.mp',
  holderName: 'Ana',
  amountArs: 10_000,
  amountSats: 0,
  amountUsdt: 8,
  network: 'polygon',
  bolt11: null,
  paymentHash: null,
  payinAddress: '0x' + 'a1'.repeat(20),
  bip21: null,
  payinTx: null,
  status: 'PENDING',
  providerStatus: 'Awaiting transfer',
  receiptUrl: null,
  expiresAt: at(HOUR),
  paidAt: null,
  createdAt: at(-HOUR),
  updatedAt: at(0),
  ...over
})
const payinTx = {
  hash: '0xt',
  amountUsdt: 8,
  confirmations: 3,
  explorerUrl: 'https://polygonscan.com/tx/0xt'
}
const cancelButton = () =>
  screen.queryByRole('button', { name: 'Cancel order' })

function show(over: Partial<Swap>) {
  respond('get', PATH, order(over) as never)
  render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
})

// What the user does next depends on this text: pay, wait, or ask for help.
describe('SwapTracker, what it says about the payment', () => {
  it('shows a deposit seen after the deadline instead of an expired order', async () => {
    show({ payinTx, expiresAt: at(-HOUR) })

    expect(
      await screen.findByRole('heading', {
        name: 'Deposit seen. Waiting for the provider.'
      })
    ).toBeInTheDocument()
    expect(screen.getByText('Deposit seen, not confirmed')).toBeInTheDocument()
    expect(screen.queryByText(/no payment/i)).toBeNull()
    expect(cancelButton()).toBeNull()
  })

  it.each([
    [
      'the deadline passed and nobody closed it yet',
      { expiresAt: at(-HOUR) },
      /still checking whether a payment arrived/
    ],
    [
      'it was closed without being checked',
      {
        status: 'EXPIRED' as const,
        providerStatus: 'Expired (provider disabled)'
      },
      /could not check whether this order was paid/
    ],
    [
      'it was closed with a deposit on chain',
      { status: 'CANCELED' as const, payinTx },
      /we saw a deposit for it/
    ]
  ])('does not say that no payment was seen when %s', async (_, over, text) => {
    show(over)

    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByText(/no payment/i)).toBeNull()
  })

  it('loads the order again when the cancel is refused', async () => {
    const seen = respond(
      'get',
      PATH,
      requests => order(requests.length > 1 ? { payinTx } : {}) as never
    )
    respondError('post', `${PATH}/cancel`, 409, 'A payment is on its way')
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Cancel order' })
    )
    expect(
      screen.getByText(/wait for Wapu to see the transaction/)
    ).toBeInTheDocument()
    const confirm = screen.getAllByRole('button', { name: 'Cancel order' })
    await userEvent.click(confirm[confirm.length - 1])

    await waitFor(() => expect(cancelButton()).toBeNull())
    expect(seen.length).toBeGreaterThan(1)
    expect(screen.getByText('Deposit seen, not confirmed')).toBeInTheDocument()
  })
})
