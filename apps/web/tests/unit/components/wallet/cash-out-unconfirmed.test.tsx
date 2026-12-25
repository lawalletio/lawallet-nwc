import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Nip47ReplyTimeoutError } from '@getalby/sdk'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'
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

import { toast } from 'sonner'
import { unresolvedPayments } from '@/lib/client/nwc/unresolved-payments'
import { CashOutScreen } from '@/components/wallet/cash-out/cash-out-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const NWC = 'nostr+walletconnect://payer'
const CBU = '0'.repeat(22)

let invoice: ReturnType<typeof signedInvoice>
const swap = (over = {}) => ({
  id: 'swap-1',
  provider: 'wapu',
  destination: CBU,
  holderName: 'Ana',
  amountArs: 10_000,
  amountSats: 1000,
  amountUsdt: null,
  network: 'lightning',
  bolt11: invoice.bolt11,
  paymentHash: invoice.paymentHash,
  payinAddress: null,
  bip21: null,
  payinTx: null,
  createdAt: new Date().toISOString(),
  expiresAt: null,
  paidAt: null,
  status: 'PENDING',
  providerStatus: null,
  receiptUrl: null,
  ...over
})
const settled = () => ({
  type: 'outgoing',
  state: 'settled',
  preimage: invoice.preimage
})
const click = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole('button', { name }))

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  clearApiCache()
  resetHarness()
  invoice = signedInvoice()
  wallet.payInvoice
    .mockReset()
    .mockRejectedValue(
      new Nip47ReplyTimeoutError('reply timeout: event x', 'INTERNAL')
    )
  wallet.lookupInvoice
    .mockReset()
    .mockResolvedValue({ type: 'outgoing', state: 'pending' })
  respond('get', '/api/users/me', {
    effectiveNwcString: NWC,
    nwcString: NWC,
    walletId: 'w1'
  })
  respond('get', '/api/wallet/swaps/quote', [
    { provider: 'wapu', sats: 1000, arsPerBtc: 1e9, minArs: null }
  ])
  respond('post', '/api/wallet/swaps', () => swap())
  respond('get', '/api/wallet/swaps/swap-1', () => swap())
  respond('get', '/api/remote-wallets/w1/connection-string', {
    connectionString: NWC
  })
})

async function openOrder() {
  const view = render(<CashOutScreen />)
  await userEvent.type(document.getElementById('cash-out-amount')!, '10000')
  await userEvent.type(document.getElementById('cash-out-destination')!, CBU)
  await userEvent.type(document.getElementById('cash-out-holder')!, 'Ana')
  await click(/Wapu/)
  await click('Continue')
  return view
}
async function payWithoutAnswer() {
  const view = await openOrder()
  await click('Pay 1,000 sats')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'A payment of 1,000 sats is not confirmed'
  )
  return view
}

it('looks an unconfirmed payment up instead of paying again', async () => {
  const paid = respond('post', '/api/wallet/swaps/swap-1/paid', () => swap())
  await payWithoutAnswer()
  expect(screen.queryByRole('button', { name: /^Pay 1,000/ })).toBeNull()

  wallet.lookupInvoice.mockResolvedValue(settled())
  await click('Check payment')

  await waitFor(() =>
    expect(paid.map(r => r.body)).toEqual([{ preimage: invoice.preimage }])
  )
  expect(await screen.findByRole('button', { name: 'Done' })).toBeVisible()
  expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
})

it('still knows the order after leaving the screen', async () => {
  const { unmount } = await payWithoutAnswer()
  unmount()

  // The provider got the payment, whatever the wallet says.
  respond('get', '/api/wallet/swaps/swap-1', () =>
    swap({ paidAt: new Date().toISOString() })
  )
  wallet.lookupInvoice.mockClear()
  render(<CashOutScreen />)
  await click('Check payment')

  expect(await screen.findByRole('button', { name: 'Done' })).toBeVisible()
  expect(wallet.lookupInvoice).not.toHaveBeenCalled()
  expect(unresolvedPayments('user-pubkey')).toEqual([])
})

it('warns about the earlier payment before another order is paid', async () => {
  const { unmount } = await payWithoutAnswer()
  unmount()

  const second = signedInvoice()
  respond('post', '/api/wallet/swaps', () =>
    swap({ id: 'swap-2', bolt11: second.bolt11 })
  )
  const paid = respond('post', '/api/wallet/swaps/swap-2/paid', () =>
    swap({ id: 'swap-2' })
  )
  await openOrder()
  expect(screen.queryByRole('button', { name: /^Pay 1,000/ })).toBeNull()

  wallet.payInvoice.mockResolvedValue({ preimage: second.preimage })
  await click('Pay again')
  await userEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', {
      name: 'Pay again'
    })
  )
  await waitFor(() => expect(paid).toHaveLength(1))
  // The first one stops warning, but it is not taken for unpaid.
  expect(unresolvedPayments('user-pubkey')).toMatchObject([
    { orderId: 'swap-1', walletId: 'w1', passed: true }
  ])
})

it('offers to pay once the wallet rules the payment out', async () => {
  await payWithoutAnswer()
  await click('Check payment')
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('own history')
    )
  )

  wallet.lookupInvoice.mockResolvedValue({
    type: 'outgoing',
    state: 'failed',
    payment_hash: invoice.paymentHash
  })
  await click('Check payment')
  expect(
    await screen.findByRole('button', { name: 'Pay 1,000 sats' })
  ).toBeEnabled()
})

it('asks for a new order once the one on screen expired', async () => {
  const second = signedInvoice()
  const orders = respond('post', '/api/wallet/swaps', seen =>
    seen.length > 1
      ? swap({ id: 'swap-2', bolt11: second.bolt11 })
      : swap({ expiresAt: new Date(Date.now() + 400).toISOString() })
  )
  await openOrder()
  expect(await screen.findByText(/order has expired/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Pay 1,000/ })).toBeNull()

  await click('New order')
  expect(
    await screen.findByRole('button', { name: 'Pay 1,000 sats' })
  ).toBeEnabled()
  expect(orders).toHaveLength(2)
  expect(wallet.payInvoice).not.toHaveBeenCalled()
})

it('checks the payment of an expired order, which cannot be paid again', async () => {
  respond('post', '/api/wallet/swaps', () =>
    swap({ expiresAt: new Date(Date.now() + 1500).toISOString() })
  )
  await openOrder()
  await click('Pay 1,000 sats')
  await screen.findByRole('button', { name: 'New order' }, { timeout: 3000 })
  expect(screen.getByRole('button', { name: 'Check payment' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Pay again' })).toBeNull()
})

it('takes the word of the user that it was not paid', async () => {
  await payWithoutAnswer()
  await click('I checked, it was not paid')
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('you will have paid twice')
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'I checked, it was not paid' })
  )
  expect(
    await screen.findByRole('button', { name: 'Pay 1,000 sats' })
  ).toBeEnabled()
  expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
})

it('counts the life of an order from its arrival, whatever the clock', async () => {
  const hours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString()
  respond('post', '/api/wallet/swaps', () =>
    swap({ createdAt: hours(-3), expiresAt: hours(-2) })
  )
  await openOrder()
  expect(
    await screen.findByRole('button', { name: 'Pay 1,000 sats' })
  ).toBeEnabled()
  expect(screen.queryByText(/order has expired/)).toBeNull()
})

const PROOF = '/api/wallet/swaps/swap-1/paid'
const PENDING_PROOF = /^You already paid this order/
/** The server takes the proof: the order is paid, and open again. */
const acceptProof = () =>
  respond('post', PROOF, () => swap({ paidAt: new Date().toISOString() }))

it('says that the proof of a payment was not sent, and sends it again', async () => {
  respondError('post', PROOF, 503, 'Busy')
  wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
  wallet.lookupInvoice.mockResolvedValue(settled())
  await openOrder()
  await click('Pay 1,000 sats')
  expect(await screen.findByText(PENDING_PROOF)).toBeVisible()

  await click('Check payment')
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Busy'))

  const sent = acceptProof()
  await click('Check payment')
  await waitFor(() => expect(screen.queryByText(PENDING_PROOF)).toBeNull())
  expect(sent.map(r => r.body)).toEqual([{ preimage: invoice.preimage }])
  expect(wallet.payInvoice).toHaveBeenCalledOnce()
})

it('sends the proof of an order that was closed meanwhile', async () => {
  await payWithoutAnswer()
  respondError('post', PROOF, 503, 'Busy')
  respond('get', '/api/wallet/swaps/swap-1', () => swap({ status: 'EXPIRED' }))
  wallet.lookupInvoice.mockResolvedValue(settled())
  await click('Check payment')
  await screen.findByRole('heading', { name: 'Order expired' })

  acceptProof()
  await click('Check payment')
  await screen.findByRole('heading', { name: 'Transfer in progress' })
  expect(screen.queryByText(PENDING_PROOF)).toBeNull()
})

it('sends nothing when the wallet does not have the proof', async () => {
  respondError('post', PROOF, 503, 'Busy')
  wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
  await openOrder()
  await click('Pay 1,000 sats')
  await screen.findByText(PENDING_PROOF)

  const sent = acceptProof()
  await click('Check payment')
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      'Your wallet did not answer with the proof of the payment'
    )
  )
  expect(sent).toEqual([])
  expect(wallet.payInvoice).toHaveBeenCalledOnce()
  expect(
    await screen.findByRole('button', { name: 'Check payment' })
  ).toBeEnabled()
})

it.each([
  ['the order has its proof', { paidAt: new Date().toISOString() }],
  ['the pesos were sent', { status: 'COMPLETED' }]
])('offers no check when %s', async (_, over) => {
  respond('post', PROOF, () => swap(over))
  wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
  await openOrder()
  await click('Pay 1,000 sats')
  await screen.findByRole('button', { name: 'Done' })
  expect(screen.queryByRole('button', { name: 'Check payment' })).toBeNull()
})
