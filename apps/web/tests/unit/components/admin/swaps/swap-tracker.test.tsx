import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import {
  ACCOUNT,
  ALIAS,
  BOLT11,
  CBU,
  swapDto
} from '@/tests/helpers/swap-ui-fixtures'
import type { Swap } from '@/components/admin/swaps/swap-shared'

const mocks = vi.hoisted(() => ({
  payInvoice: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  payInvoice: mocks.payInvoice
}))

import { SwapTracker } from '@/components/admin/swaps/swap-tracker'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'
import { formatDateTime } from '@/lib/client/format'
import {
  InvoicePaidError,
  PaymentUnconfirmedError
} from '@/lib/client/nwc/errors'
import {
  destinationDigest,
  saveUnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'

const SWAP_PATH = '/api/wallet/swaps/swap-1'
const CANCEL_PATH = `${SWAP_PATH}/cancel`
const PAID_PATH = `${SWAP_PATH}/paid`
const NWC = 'nostr+walletconnect://wallet-of-the-user'
const SPARE_NWC = 'nostr+walletconnect://spare-wallet'
const PAID_AT = '2026-08-10T11:02:00.000Z'
const USDT_ADDRESS = '0x' + 'a1b2c3d4e5'.repeat(4)

/** What the server answers for the swap right now; tests move it on. */
let current: Swap
let swapRequests: ReturnType<typeof respond>

function setup() {
  const onNew = vi.fn()
  render(<SwapTracker swapId="swap-1" onNew={onNew} />)
  return { onNew }
}

const headline = (name: string) => screen.findByRole('heading', { name })
const cancelButton = () =>
  screen.queryByRole('button', { name: 'Cancel order' })
const payButton = () => screen.findByRole('button', { name: 'Pay 12,500 sats' })

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  clearApiCache()
  resetHarness()
  current = swapDto()
  swapRequests = respond('get', SWAP_PATH, () => current)
  respondError('get', `/api/wallet/alias/${ALIAS}`, 404, 'Account not found')
  // The wallet that pays is the last one: neither the first nor the only one.
  respond('get', '/api/remote-wallets', [
    { id: 'w-node', name: 'Node', type: 'LND', isDefault: false },
    { id: 'w-spare', name: 'Spare wallet', type: 'NWC', isDefault: false },
    { id: 'w-main', name: 'Main wallet', type: 'NWC', isDefault: true }
  ])
  for (const [id, connectionString] of [
    ['w-node', 'lnd://node'],
    ['w-spare', SPARE_NWC],
    ['w-main', NWC]
  ]) {
    respond('get', `/api/remote-wallets/${id}/balance`, { balanceSats: 50_000 })
    respond('get', `/api/remote-wallets/${id}/connection-string`, {
      connectionString
    })
  }
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SwapTracker status', () => {
  it('says the swap was not found and offers a new one', async () => {
    respondError('get', SWAP_PATH, 404, 'Swap not found')
    const { onNew } = setup()

    expect(await screen.findByText('Swap not found.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'New swap' }))
    expect(onNew).toHaveBeenCalledOnce()
  })

  it('says that a swap could not be loaded, and loads it again', async () => {
    respondError('get', SWAP_PATH, 503, 'Database unavailable')
    setup()

    expect(await screen.findByText('Database unavailable')).toBeInTheDocument()
    expect(screen.queryByText('Swap not found.')).toBeNull()
    respond('get', SWAP_PATH, current)
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await headline('Waiting for your payment.')
  })

  it('shows an unpaid order as waiting for payment, with the order details', async () => {
    setup()

    await headline('Waiting for your payment.')
    expect(screen.getByText('to Juan Perez')).toBeInTheDocument()

    const details = screen.getByText('Destination').closest('dl')!
    expect(details).toHaveTextContent('Awaiting payment')
    expect(details).toHaveTextContent(ALIAS)
    expect(details).toHaveTextContent('12,500 sats')
    expect(details).toHaveTextContent('1 sat = 0,8000 ARS')
    expect(details).toHaveTextContent('Wapu')
    expect(details).toHaveTextContent('Lightning')
    expect(details).toHaveTextContent('swap-1')

    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled()
    expect(cancelButton()).toBeEnabled()
    expect(await payButton()).toBeEnabled()
  })

  it('shows a paid order as on its way, with the provider estimate', async () => {
    current = swapDto({ paidAt: PAID_AT, providerStatus: 'Processing' })
    setup()

    await headline('Sats sent. Pesos on the way.')
    expect(
      screen.getByText(
        'The provider is wiring the pesos. Estimated arrival: 5–120 min.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('Processing · est. 5–120 min')).toBeInTheDocument()
    expect(screen.getByText(formatDateTime(PAID_AT))).toBeInTheDocument()
    expect(screen.getByText('Transfer in progress')).toBeInTheDocument()
  })

  it('gives the usual delay when the provider states no estimate', async () => {
    current = swapDto({ provider: 'bullbitcoin', paidAt: PAID_AT })
    setup()

    await headline('Sats sent. Pesos on the way.')
    expect(
      screen.getByText(
        'The provider is wiring the pesos. Bank transfers usually land within minutes.'
      )
    ).toBeInTheDocument()
  })

  it('says USDT was received for a paid USDT order', async () => {
    current = swapDto({
      network: 'polygon',
      amountSats: 0,
      amountUsdt: 8,
      bolt11: null,
      payinAddress: USDT_ADDRESS,
      paidAt: PAID_AT
    })
    setup()

    await headline('USDT received. Pesos on the way.')
    const details = screen.getByText('Destination').closest('dl')!
    expect(details).toHaveTextContent('8 USDT')
    expect(details).toHaveTextContent('1 USDT = 1.250 ARS')
    expect(details).toHaveTextContent('USDT · Polygon')
  })

  it('shows a delivered order as done, with nothing left to do', async () => {
    current = swapDto({ status: 'COMPLETED', paidAt: PAID_AT })
    setup()

    await headline('Pesos delivered.')
    expect(
      screen.getByText('The bank transfer was completed.')
    ).toBeInTheDocument()
    expect(screen.getByText('Delivered')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Check status' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
  })

  it('shows a failed transfer and points to the admin', async () => {
    current = swapDto({ status: 'FAILED', paidAt: PAID_AT })
    setup()

    await headline('Transfer failed.')
    expect(
      screen.getByText(
        /The provider reported a failure\. Contact the community admin/
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
  })

  it.each([
    [
      'EXPIRED',
      'Order expired.',
      'We saw no payment before this order expired. If you did pay it, contact the community admin with the order id below.'
    ],
    [
      'CANCELED',
      'Order canceled.',
      'You canceled this order and we saw no payment for it. If you did pay it, contact the community admin with the order id below.'
    ]
  ] as const)(
    'shows a %s order as closed, with no payment seen',
    async (status, title, body) => {
      current = swapDto({ status })
      setup()

      await headline(title)
      expect(screen.getByText(body)).toBeInTheDocument()
      expect(screen.getByText('No payment seen')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Check status' })).toBeNull()
      expect(cancelButton()).toBeNull()
    }
  )

  it('treats a lapsed invoice as expired before the server says so, and keeps checking', async () => {
    current = swapDto({ expiresAt: '2020-01-01T00:00:00.000Z' })
    setup()

    await headline('Order expired.')
    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
    expect(cancelButton()).toBeNull()
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled()
  })

  it('flips to expired the moment the invoice lapses and asks the server again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    current = swapDto({
      expiresAt: new Date(Date.now() + 2_000).toISOString()
    })
    setup()
    await headline('Waiting for your payment.')
    const before = swapRequests.length

    await act(() => vi.advanceTimersByTimeAsync(3_100))

    await headline('Order expired.')
    await waitFor(() => expect(swapRequests.length).toBeGreaterThan(before))
  })

  it('shows the verified bank account once the destination resolves', async () => {
    respond('get', `/api/wallet/alias/${CBU}`, { ...ACCOUNT, alias: null })
    current = swapDto({ destination: CBU })
    setup()

    await headline('Waiting for your payment.')
    expect(await screen.findByLabelText('Verified holder')).toBeInTheDocument()
    expect(
      screen.getByText('DNI 12.345.678 · Mercado Pago')
    ).toBeInTheDocument()
    expect(screen.queryByText('to Juan Perez')).toBeNull()
    // A CBU has no alias to show.
    expect(screen.queryByText('Alias')).toBeNull()
  })

  it('keeps the alias the order was created with when the lookup returns none', async () => {
    respond('get', `/api/wallet/alias/${ALIAS}`, { ...ACCOUNT, alias: null })
    setup()

    const alias = await screen.findByText('Alias')
    expect(alias.nextElementSibling).toHaveTextContent(ALIAS)
  })

  it('opens the detail of a timeline step', async () => {
    setup()
    await headline('Waiting for your payment.')

    await userEvent.click(
      screen.getByRole('button', { name: /Wapu bank transfer/ })
    )

    expect(
      await screen.findByRole('dialog', { name: 'Wapu bank transfer' })
    ).toBeInTheDocument()
  })
})

describe('SwapTracker live updates', () => {
  it('moves on when the server announces a change', async () => {
    setup()
    await headline('Waiting for your payment.')

    current = swapDto({ paidAt: PAID_AT })
    act(() => bumpSSEVersions(['swaps:updated']))

    await headline('Sats sent. Pesos on the way.')
    expect(cancelButton()).toBeNull()
  })

  it('asks the provider again on Check status, once at a time', async () => {
    setup()
    await headline('Waiting for your payment.')

    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let checks = 0
    server.use(
      http.get(`*${SWAP_PATH}`, async () => {
        checks += 1
        await gate
        return HttpResponse.json(
          swapDto({ status: 'COMPLETED', paidAt: PAID_AT })
        )
      })
    )

    await userEvent.click(screen.getByRole('button', { name: 'Check status' }))
    const checking = await screen.findByRole('button', { name: 'Checking…' })
    expect(checking).toBeDisabled()
    await userEvent.click(checking)

    release()
    await headline('Pesos delivered.')
    expect(checks).toBe(1)
  })
})

describe('SwapTracker cancel', () => {
  it('offers no cancel for an order the server reports as paid', async () => {
    current = swapDto({ paidAt: PAID_AT })
    setup()

    await headline('Sats sent. Pesos on the way.')
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled()
    expect(cancelButton()).toBeNull()
  })

  it('asks for confirmation and cancels nothing when the user keeps the order', async () => {
    const cancels = respond(
      'post',
      CANCEL_PATH,
      swapDto({ status: 'CANCELED' })
    )
    setup()
    await headline('Waiting for your payment.')

    await userEvent.click(cancelButton()!)
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Cancel this order?'
    })
    expect(dialog).toHaveTextContent('Don’t pay this invoice afterwards')
    await settle()
    expect(cancels).toHaveLength(0)

    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Keep order' })
    )

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(cancels).toHaveLength(0)
    expect(
      screen.getByRole('heading', { name: 'Waiting for your payment.' })
    ).toBeInTheDocument()
  })

  it('cancels the order once confirmed and shows it as canceled', async () => {
    const cancels = respond(
      'post',
      CANCEL_PATH,
      () => (current = swapDto({ status: 'CANCELED' }))
    )
    setup()
    await headline('Waiting for your payment.')

    await userEvent.click(cancelButton()!)
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel order'
      })
    )

    await headline('Order canceled.')
    expect(cancels).toHaveLength(1)
    expect(mocks.toast.success).toHaveBeenCalledWith('Order canceled')
    expect(cancelButton()).toBeNull()
  })

  it('shows the reason when the server refuses to cancel, and keeps the order', async () => {
    respondError(
      'post',
      CANCEL_PATH,
      409,
      'Only an unpaid order can be canceled'
    )
    setup()
    await headline('Waiting for your payment.')

    await userEvent.click(cancelButton()!)
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel order'
      })
    )

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'Only an unpaid order can be canceled'
      )
    )
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(
      screen.getByRole('heading', { name: 'Waiting for your payment.' })
    ).toBeInTheDocument()
  })

  it('warns not to send the deposit when cancelling an on-chain order', async () => {
    current = swapDto({
      provider: 'bullbitcoin',
      network: 'bitcoin',
      bolt11: null,
      payinAddress: 'bc1qorderdeposit',
      bip21: 'bitcoin:bc1qorderdeposit?amount=0.000125',
      expiresAt: '2099-01-01T00:00:00.000Z'
    })
    setup()

    await headline('Waiting for your payment.')
    expect(
      screen.getByText(/Send the deposit below before the deadline/)
    ).toBeInTheDocument()
    expect(screen.getByText('bc1qorderdeposit')).toBeInTheDocument()
    expect(
      screen.getByText(`Send before ${formatDateTime(current.expiresAt)}`)
    ).toBeInTheDocument()
    expect(screen.getByText('On-chain payment')).toBeInTheDocument()
    // A deposit is sent from another wallet: nothing to pay from here.
    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()

    await userEvent.click(cancelButton()!)
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'Don’t send to this address afterwards'
    )
  })
})

describe('SwapTracker pay', () => {
  it('pays the order invoice from the primary wallet and proves it to the server', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    const paid = respond('post', PAID_PATH, swapDto({ paidAt: PAID_AT }))
    setup()

    expect(await screen.findByText('Balance: 50,000 sats')).toBeInTheDocument()
    await userEvent.click(await payButton())

    await waitFor(() => expect(paid).toHaveLength(1))
    expect(paid[0].body).toEqual({ preimage: 'pre-1' })
    expect(mocks.payInvoice).toHaveBeenCalledExactlyOnceWith(
      NWC,
      BOLT11,
      undefined,
      expect.objectContaining({
        account: 'user-pubkey',
        destination: ALIAS,
        walletId: 'w-main',
        orderId: 'swap-1',
        again: []
      })
    )
  })

  it('cannot be paid twice while the payment is in flight', async () => {
    let settlePayment!: (value: { preimage: string }) => void
    mocks.payInvoice.mockReturnValue(
      new Promise(resolve => (settlePayment = resolve))
    )
    const paid = respond('post', PAID_PATH, swapDto({ paidAt: PAID_AT }))
    setup()

    await userEvent.click(await payButton())
    const paying = await screen.findByRole('button', { name: 'Paying…' })
    expect(paying).toBeDisabled()
    await userEvent.click(paying)

    settlePayment({ preimage: 'pre-1' })
    await waitFor(() => expect(paid).toHaveLength(1))
    expect(mocks.payInvoice).toHaveBeenCalledOnce()
  })

  // Wrong in the source: the paid order in the `/paid` answer is not used.
  it('stops offering pay and cancel as soon as the payment went through', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    const paid = respond(
      'post',
      PAID_PATH,
      () => (current = swapDto({ paidAt: PAID_AT }))
    )
    setup()

    await userEvent.click(await payButton())
    await waitFor(() => expect(paid).toHaveLength(1))
    await settle(100)

    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
    expect(cancelButton()).toBeNull()
  })

  it('proves an order paid before, or says that it is paid', async () => {
    mocks.payInvoice.mockRejectedValue(new InvoicePaidError())
    setup()
    await userEvent.click(await payButton())
    expect(
      await screen.findByText('This invoice is already paid.')
    ).toBeInTheDocument()
    // The order as the server has it by then.
    await waitFor(() => expect(swapRequests).toHaveLength(2))
  })

  it('shows the wallet reason when it refuses the payment and proves nothing', async () => {
    mocks.payInvoice.mockRejectedValue(new Error('Insufficient balance'))
    const paid = respond('post', PAID_PATH, swapDto({ paidAt: PAID_AT }))
    setup()

    await userEvent.click(await payButton())

    expect(await screen.findByText('Insufficient balance')).toBeInTheDocument()
    await settle()
    expect(paid).toHaveLength(0)
    expect(
      screen.getByRole('heading', { name: 'Waiting for your payment.' })
    ).toBeInTheDocument()
  })

  it('does not offer to pay again when the wallet never answered', async () => {
    // What the payer leaves on record when the wallet does not answer.
    mocks.payInvoice.mockImplementation(async () => {
      saveUnresolvedPayment({
        id: BOLT11,
        account: 'user-pubkey',
        to: destinationDigest(ALIAS),
        walletId: 'w-main',
        orderId: 'swap-1',
        amountSats: 12_500,
        expiresAt: null,
        sentAt: Date.now(),
        attempts: ['1'],
        rejected: [],
        failures: []
      })
      throw new PaymentUnconfirmedError(BOLT11)
    })
    setup()

    await userEvent.click(await payButton())

    expect(
      await screen.findByRole('button', { name: 'Check payment' })
    ).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Pay 12/ })).toBeNull()
  })

  it('pays from an NWC wallet when the primary one is of another kind', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    respond('get', '/api/remote-wallets', [
      { id: 'w-node', name: 'Node', type: 'LND', isDefault: true },
      { id: 'w-spare', name: 'Spare wallet', type: 'NWC', isDefault: false }
    ])
    respond('post', PAID_PATH, swapDto({ paidAt: PAID_AT }))
    setup()

    await userEvent.click(await payButton())

    await waitFor(() =>
      expect(mocks.payInvoice).toHaveBeenCalledExactlyOnceWith(
        SPARE_NWC,
        BOLT11,
        undefined,
        expect.objectContaining({
          account: 'user-pubkey',
          destination: ALIAS,
          walletId: 'w-spare',
          orderId: 'swap-1',
          again: []
        })
      )
    )
  })

  it('refuses to pay from a wallet that holds less than the order', async () => {
    respond('get', '/api/remote-wallets/w-main/balance', { balanceSats: 100 })
    setup()

    expect(
      await screen.findByText('Balance: 100 sats — not enough for this swap')
    ).toBeInTheDocument()
    expect(await payButton()).toBeDisabled()
  })
})

describe('SwapTracker receipts', () => {
  it('shows the provider receipt image, and a plain link when it cannot load', async () => {
    current = swapDto({
      status: 'COMPLETED',
      paidAt: PAID_AT,
      receiptUrl: 'https://wapu.example/receipt.png'
    })
    setup()

    const image = await screen.findByRole('img', {
      name: 'Bank transfer receipt'
    })
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      'https://wapu.example/receipt.png'
    )

    fireEvent.error(image)

    expect(
      screen.getByRole('link', { name: 'View the bank receipt' })
    ).toHaveAttribute('href', 'https://wapu.example/receipt.png')
    expect(
      screen.queryByRole('img', { name: 'Bank transfer receipt' })
    ).toBeNull()
  })

  it('issues a PDF receipt for a delivered Bull Bitcoin order only', async () => {
    respondError('get', `${SWAP_PATH}/receipt`, 409, 'Not ready')
    current = swapDto({
      provider: 'bullbitcoin',
      status: 'COMPLETED',
      paidAt: PAID_AT
    })
    setup()

    await headline('Pesos delivered.')
    expect(screen.getByText('Transfer receipt (PDF)')).toBeInTheDocument()
  })

  it('issues no PDF receipt for a Wapu order', async () => {
    current = swapDto({ status: 'COMPLETED', paidAt: PAID_AT })
    setup()

    await headline('Pesos delivered.')
    expect(screen.queryByText('Transfer receipt (PDF)')).toBeNull()
  })
})
