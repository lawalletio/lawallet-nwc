import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Nip47ReplyTimeoutError } from '@getalby/sdk'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'

const wallet = vi.hoisted(() => ({
  payInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  getNwcClient: async () => wallet
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: {} })
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { CashOutScreen } from '@/components/wallet/cash-out/cash-out-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const NWC = 'nostr+walletconnect://payer'
const CBU = '0'.repeat(22)

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

it('looks an unconfirmed cash-out payment up instead of paying again', async () => {
  const user = userEvent.setup()
  const invoice = signedInvoice()
  const swap = {
    id: 'swap-1',
    provider: 'wapu',
    destination: CBU,
    holderName: 'Ana',
    amountArs: 10_000,
    amountSats: 1000,
    amountUsdt: null,
    network: 'lightning',
    bolt11: invoice.bolt11,
    payinAddress: null,
    bip21: null,
    payinTx: null,
    expiresAt: null,
    paidAt: null,
    status: 'PENDING',
    providerStatus: null,
    receiptUrl: null
  }
  wallet.payInvoice.mockRejectedValue(
    new Nip47ReplyTimeoutError('reply timeout: event x', 'INTERNAL')
  )
  wallet.lookupInvoice.mockResolvedValue({ type: 'outgoing', state: 'pending' })
  respond('get', '/api/users/me', { effectiveNwcString: NWC, nwcString: NWC })
  respond('get', '/api/wallet/swaps/quote', [
    { provider: 'wapu', sats: 1000, arsPerBtc: 1e9, minArs: null }
  ])
  respond('post', '/api/wallet/swaps', swap)
  const paid = respond('post', '/api/wallet/swaps/swap-1/paid', swap)

  render(<CashOutScreen />)
  await user.type(document.getElementById('cash-out-amount')!, '10000')
  await user.type(document.getElementById('cash-out-destination')!, CBU)
  await user.type(screen.getAllByRole('textbox').at(-1)!, 'Ana')
  await user.click(await screen.findByRole('button', { name: /Wapu/ }))
  await user.click(screen.getByRole('button', { name: 'Continue' }))
  await user.click(
    await screen.findByRole('button', { name: 'Pay 1,000 sats' })
  )

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'It may still go through'
  )
  expect(screen.queryByRole('button', { name: /^Pay/ })).toBeNull()

  wallet.lookupInvoice.mockResolvedValue({
    type: 'outgoing',
    state: 'settled',
    preimage: invoice.preimage
  })
  await user.click(screen.getByRole('button', { name: 'Check payment' }))

  await waitFor(() =>
    expect(paid.map(r => r.body)).toEqual([{ preimage: invoice.preimage }])
  )
  expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
})
