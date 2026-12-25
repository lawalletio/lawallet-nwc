import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/client/nwc', () => ({
  parseDestination: (bolt11: string) => ({
    kind: 'invoice',
    bolt11,
    amountSats: 1000
  }),
  payInvoice: vi.fn(async () => {
    throw new Error('No route')
  }),
  payLnurl: vi.fn(),
  makeInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))

import { toast } from 'sonner'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const BALANCE = '/api/remote-wallets/w1/balance'

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets/w1/connection-string', {
    connectionString: 'nostr+walletconnect://test'
  })
})

async function send() {
  const user = userEvent.setup()
  render(<WalletActions walletId="w1" walletName="Savings" disabled={false} />)
  await user.click(screen.getByRole('button', { name: 'Send' }))
  const destination = screen.getByPlaceholderText(
    'Lightning address or invoice'
  )
  await waitFor(() => expect(destination).toBeEnabled())
  await user.type(destination, 'lnbc10u1test')
  await user.click(screen.getByRole('button', { name: 'Continue' }))
}

it('does not take a wallet that stopped answering for a payment that left', async () => {
  respond('get', BALANCE, reads =>
    reads.length === 1
      ? { balanceSats: 5000, reachable: true }
      : { balanceSats: 0, reachable: false }
  )
  await send()

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No route'))
  expect(screen.queryByText('Payment sent')).toBeNull()
})

it('still takes the balance going down by the amount as proof', async () => {
  respond('get', BALANCE, reads => ({
    balanceSats: reads.length === 1 ? 5000 : 3990,
    reachable: true
  }))
  await send()

  expect(await screen.findByText('Payment sent')).toBeInTheDocument()
})
