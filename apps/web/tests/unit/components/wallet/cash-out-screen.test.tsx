import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  type SeenRequest
} from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  back: vi.fn(),
  payInvoice: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: mocks.replace,
    push: vi.fn(),
    back: mocks.back,
    prefetch: vi.fn()
  })
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess }
}))

vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  payInvoice: mocks.payInvoice
}))

import {
  CashOutHeader,
  CashOutScreen
} from '@/components/wallet/cash-out/cash-out-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { InvoicePaidError } from '@/lib/client/nwc/errors'

const NWC = 'nostr+walletconnect://wallet-of-the-user'
const BOLT11 = 'lnbc125u1cashoutorder'
const ALIAS = 'mi.alias.mp'
const CBU = '0000003100010000000001'
const QUOTE_PATH = '/api/wallet/swaps/quote'

/** Amounts are rendered with the runtime's locale, so expect them the same way. */
const n = (value: number) => value.toLocaleString()

const QUOTES = [
  { provider: 'bullbitcoin', sats: 12345, arsPerBtc: 81_000_000, minArs: 5000 },
  { provider: 'wapu', sats: 12500, arsPerBtc: 80_000_000, minArs: null }
]

const SWAP = {
  id: 'swap-1',
  provider: 'wapu',
  destination: ALIAS,
  holderName: 'Juan Perez',
  amountArs: 10000,
  amountSats: 12500,
  amountUsdt: null,
  network: 'lightning',
  bolt11: BOLT11,
  payinAddress: null,
  bip21: null,
  payinTx: null,
  expiresAt: null,
  paidAt: null,
  status: 'PENDING',
  receiptUrl: null
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => (resolve = r))
  return { promise, resolve }
}

function setup() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<CashOutScreen />)
  return user
}

type User = ReturnType<typeof userEvent.setup>

/** Types the form and lets the amount/destination debounce elapse. */
async function fill(
  user: User,
  {
    amount = '10000',
    destination = ALIAS,
    holder = 'Juan Perez'
  }: { amount?: string; destination?: string; holder?: string } = {}
) {
  await user.type(screen.getByLabelText('Amount in pesos'), amount)
  if (destination) {
    await user.type(screen.getByLabelText('CBU, CVU or alias'), destination)
  }
  if (holder) {
    await user.type(screen.getByLabelText('Account holder name'), holder)
  }
  await act(() => vi.advanceTimersByTimeAsync(700))
}

const continueButton = () => screen.getByRole('button', { name: 'Continue' })
const posts = (seen: SeenRequest[]) => seen.filter(r => r.method === 'POST')

/** Fills the form, picks Wapu over Lightning and creates the order. */
async function reachConfirm(user: User) {
  await fill(user)
  await user.click(await screen.findByRole('button', { name: /Wapu/ }))
  await user.click(continueButton())
  return screen.findByRole('button', { name: `Pay ${n(12500)} sats` })
}

/** Pays the confirmed order so the status screen is showing. */
async function reachStatus(user: User) {
  mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
  respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
  await user.click(await reachConfirm(user))
  await screen.findByRole('heading', { name: 'Transfer in progress' })
}

let settings: Record<string, string>
let me: { effectiveNwcString: string | null; nwcString: string }

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  settings = {}
  me = { effectiveNwcString: NWC, nwcString: '' }
  respond('get', '/api/settings', () => settings)
  respond('get', '/api/users/me', () => me)
  respond('get', QUOTE_PATH, QUOTES)
  respond('post', '/api/wallet/swaps', SWAP)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CashOutScreen form', () => {
  it('asks for quotes for the typed amount and shows each provider price in sats', async () => {
    const seen = respond('get', QUOTE_PATH, QUOTES)
    const user = setup()

    await user.type(screen.getByLabelText('Amount in pesos'), '10000')
    await act(() => vi.advanceTimersByTimeAsync(700))

    expect(
      await screen.findByRole('button', { name: /Bull Bitcoin/ })
    ).toHaveTextContent(`${n(12345)} sats`)
    expect(screen.getByRole('button', { name: /Wapu/ })).toHaveTextContent(
      `${n(12500)} sats`
    )
    expect(seen).toEqual([
      {
        method: 'GET',
        path: `${QUOTE_PATH}?amountArs=10000`,
        body: null,
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it('keeps what was typed and asks to write the amount again when it is not one', async () => {
    const user = setup()

    await user.type(screen.getByLabelText('Amount in pesos'), '$ 1a0.5x')

    expect(screen.getByLabelText('Amount in pesos')).toHaveValue('$ 1a0.5x')
    expect(screen.getByText(/That amount is not clear/)).toBeInTheDocument()
  })

  it('shows no provider list before an amount is typed', () => {
    setup()

    expect(screen.queryByText('Provider')).toBeNull()
    expect(continueButton()).toBeDisabled()
  })

  it('rejects a destination that is neither a 22-digit CBU nor an alias', async () => {
    const user = setup()

    await user.type(screen.getByLabelText('CBU, CVU or alias'), 'abc')

    expect(
      screen.getByText('Enter a 22-digit CBU/CVU or a 6–20 character alias')
    ).toBeInTheDocument()
    expect(screen.getByLabelText('CBU, CVU or alias')).toBeInvalid()
  })

  it('does not let the order be created until a provider is picked', async () => {
    const seen = respond('post', '/api/wallet/swaps', SWAP)
    const user = setup()

    await fill(user)
    await screen.findByRole('button', { name: /Wapu/ })

    expect(continueButton()).toBeDisabled()
    await user.click(continueButton())
    expect(seen).toEqual([])
  })

  it('does not let the order be created without the account holder name', async () => {
    const user = setup()

    await fill(user, { holder: '' })
    await user.click(await screen.findByRole('button', { name: /Wapu/ }))

    expect(continueButton()).toBeDisabled()
  })

  it('blocks a provider whose minimum is above the amount', async () => {
    const user = setup()

    await fill(user, { amount: '3000', destination: CBU })

    const bull = await screen.findByRole('button', { name: /Bull Bitcoin/ })
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Minimum 5.000 ARS')
    expect(screen.getByRole('button', { name: /Wapu/ })).toBeEnabled()
  })

  it('blocks a provider that could not quote the amount', async () => {
    respond('get', QUOTE_PATH, [
      { provider: 'bullbitcoin', sats: null, arsPerBtc: null, minArs: null },
      { ...QUOTES[1], error: 'upstream timeout' }
    ])
    const user = setup()

    await fill(user, { destination: CBU })

    const bull = await screen.findByRole('button', { name: /Bull Bitcoin/ })
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Unavailable')
    expect(screen.getByRole('button', { name: /Wapu/ })).toBeDisabled()
    expect(continueButton()).toBeDisabled()
  })

  it('says no provider is available when the quote request fails', async () => {
    respondError('get', QUOTE_PATH, 500)
    const user = setup()

    await fill(user)

    expect(
      await screen.findByText('No cash-out provider is available right now.')
    ).toBeInTheDocument()
    expect(continueButton()).toBeDisabled()
  })

  it('asks Bull Bitcoin users for a CBU/CVU when the destination is an alias', async () => {
    const user = setup()

    await fill(user)

    const bull = await screen.findByRole('button', { name: /Bull Bitcoin/ })
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Needs a CBU/CVU')
  })

  it('lets Bull Bitcoin be picked for a 22-digit CBU', async () => {
    const user = setup()

    await fill(user, { destination: CBU })
    const bull = await screen.findByRole('button', { name: /Bull Bitcoin/ })
    await user.click(bull)

    expect(bull).toHaveAttribute('aria-pressed', 'true')
    expect(continueButton()).toBeEnabled()
  })
})

describe('CashOutScreen account lookup', () => {
  beforeEach(() => {
    settings = { integration_alias: 'true' }
  })

  it('shows the owner and bank of a resolved alias and fills in the holder name', async () => {
    const lookup = deferred<void>()
    server.use(
      http.get(`*/api/wallet/alias/${ALIAS}`, async () => {
        await lookup.promise
        return HttpResponse.json({
          cvu: CBU,
          alias: ALIAS,
          bank: 'Banco Test',
          owners: [{ name: 'Juan Perez' }]
        })
      })
    )
    const user = setup()

    await fill(user, { holder: '' })
    expect(screen.getByText('Looking up account…')).toBeInTheDocument()
    lookup.resolve()

    expect(
      await screen.findByText('Juan Perez · Bank: Banco Test')
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Account holder name')).toHaveValue(
      'Juan Perez'
    )
    // The alias resolved to a CVU, so Bull Bitcoin can pay it.
    expect(screen.getByRole('button', { name: /Bull Bitcoin/ })).toBeEnabled()
  })

  it('says the account was not found and keeps the holder name empty', async () => {
    respondError('get', `/api/wallet/alias/${ALIAS}`, 404, 'Not found')
    const user = setup()

    await fill(user, { holder: '' })

    expect(await screen.findByText('Account not found')).toBeInTheDocument()
    expect(screen.getByLabelText('Account holder name')).toHaveValue('')
    expect(continueButton()).toBeDisabled()
  })
})

describe('CashOutScreen order', () => {
  it('creates the order and shows what will be paid before any payment is made', async () => {
    const seen = respond('post', '/api/wallet/swaps', SWAP)
    const user = setup()

    await reachConfirm(user)

    expect(posts(seen)).toEqual([
      {
        method: 'POST',
        path: '/api/wallet/swaps',
        body: {
          amountArs: 10000,
          destination: ALIAS,
          holderName: 'Juan Perez',
          provider: 'wapu'
        },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(screen.getByText('You pay')).toBeInTheDocument()
    expect(screen.getByText(n(12500))).toBeInTheDocument()
    expect(screen.getByText('10.000 ARS')).toBeInTheDocument()
    expect(screen.getByText(`Juan Perez · ${ALIAS}`)).toBeInTheDocument()
    expect(screen.getByText('Wapu · Lightning')).toBeInTheDocument()
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })

  it('creates the order once when Continue is tapped again while it is in flight', async () => {
    const gate = deferred<void>()
    const seen: string[] = []
    server.use(
      http.post('*/api/wallet/swaps', async ({ request }) => {
        seen.push(request.url)
        await gate.promise
        return HttpResponse.json(SWAP)
      })
    )
    const user = setup()
    await fill(user)
    await user.click(await screen.findByRole('button', { name: /Wapu/ }))

    await user.click(continueButton())
    const busy = await screen.findByRole('button', { name: 'Preparing order…' })
    expect(busy).toBeDisabled()
    await user.click(busy)
    gate.resolve()

    await screen.findByRole('button', { name: `Pay ${n(12500)} sats` })
    expect(seen).toHaveLength(1)
  })

  it('shows the provider error and stays on the form when the order is refused', async () => {
    respondError(
      'post',
      '/api/wallet/swaps',
      400,
      'Amount is above the provider limit'
    )
    const user = setup()
    await fill(user)
    await user.click(await screen.findByRole('button', { name: /Wapu/ }))

    await user.click(continueButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Amount is above the provider limit'
      )
    )
    expect(screen.queryByText('You pay')).toBeNull()
    expect(continueButton()).toBeEnabled()
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })
})

describe('CashOutScreen payment', () => {
  it('pays the order invoice from the user wallet and reports the preimage', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 2 })
    const paid = respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
    const user = setup()

    await user.click(await reachConfirm(user))

    expect(
      await screen.findByRole('heading', { name: 'Transfer in progress' })
    ).toBeInTheDocument()
    expect(mocks.payInvoice).toHaveBeenCalledExactlyOnceWith(
      NWC,
      BOLT11,
      undefined,
      expect.objectContaining({ orderId: 'swap-1', again: undefined })
    )
    expect(paid.map(r => r.body)).toEqual([{ preimage: 'pre-1' }])
    expect(
      screen.getByText(
        'Your sats were sent. The bank transfer usually lands within minutes.'
      )
    ).toBeInTheDocument()
  })

  it('goes on without a proof when the invoice was already paid', async () => {
    mocks.payInvoice.mockRejectedValue(new InvoicePaidError())
    const reported = respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
    const user = setup()

    await user.click(await reachConfirm(user))
    expect(
      await screen.findByRole('heading', { name: 'Transfer in progress' })
    ).toBeInTheDocument()
    expect(reported).toEqual([])
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      'This invoice is already paid.'
    )
  })

  it('pays from the wallet the account has now, not the one it had when the screen opened', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
    const user = setup()
    const pay = await reachConfirm(user)
    const replacement = 'nostr+walletconnect://replacement-wallet'
    me = { effectiveNwcString: replacement, nwcString: '' }

    await user.click(pay)

    await screen.findByRole('heading', { name: 'Transfer in progress' })
    expect(
      mocks.payInvoice.mock.calls.map(([wallet, invoice]) => [wallet, invoice])
    ).toEqual([[replacement, BOLT11]])
  })

  it('pays once when Pay is tapped again while the wallet is still answering', async () => {
    const payment = deferred<{ preimage: string }>()
    mocks.payInvoice.mockReturnValue(payment.promise)
    respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
    const user = setup()

    await user.click(await reachConfirm(user))
    const paying = await screen.findByRole('button', { name: 'Paying…' })
    expect(paying).toBeDisabled()
    await user.click(paying)
    payment.resolve({ preimage: 'pre-1' })

    await screen.findByRole('heading', { name: 'Transfer in progress' })
    expect(mocks.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('does not report the order as paid when the wallet rejects the payment', async () => {
    mocks.payInvoice.mockRejectedValue(new Error('Insufficient balance'))
    const paid = respond('post', '/api/wallet/swaps/swap-1/paid', SWAP)
    const user = setup()

    await user.click(await reachConfirm(user))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Insufficient balance')
    )
    expect(paid).toEqual([])
    expect(screen.queryByText('Transfer in progress')).toBeNull()
    expect(
      screen.getByRole('button', { name: `Pay ${n(12500)} sats` })
    ).toBeEnabled()
  })

  it('refuses to pay when the user has no wallet connected', async () => {
    me = { effectiveNwcString: null, nwcString: '' }
    const user = setup()

    await user.click(await reachConfirm(user))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Connect a wallet to cash out.'
      )
    )
    expect(mocks.payInvoice).not.toHaveBeenCalled()
    expect(screen.queryByText('Transfer in progress')).toBeNull()
  })

  it('still tracks the transfer when the paid report cannot be delivered', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    respondError('post', '/api/wallet/swaps/swap-1/paid', 500)
    const user = setup()

    await user.click(await reachConfirm(user))

    expect(
      await screen.findByRole('heading', { name: 'Transfer in progress' })
    ).toBeInTheDocument()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })
})

describe('CashOutScreen transfer status', () => {
  it('shows the pesos as sent with the receipt once the provider settles', async () => {
    const polls = respond('get', '/api/wallet/swaps/swap-1', {
      ...SWAP,
      status: 'COMPLETED',
      receiptUrl: 'https://provider.example/receipt/1'
    })
    const user = setup()
    await reachStatus(user)
    expect(polls).toEqual([])

    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(
      await screen.findByRole('heading', { name: 'Pesos sent' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('The bank transfer was completed.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View receipt' })).toHaveAttribute(
      'href',
      'https://provider.example/receipt/1'
    )
  })

  it('stops asking the provider once the transfer settled', async () => {
    const polls = respond('get', '/api/wallet/swaps/swap-1', {
      ...SWAP,
      status: 'COMPLETED'
    })
    const user = setup()
    await reachStatus(user)

    await act(() => vi.advanceTimersByTimeAsync(5000))
    await screen.findByRole('heading', { name: 'Pesos sent' })
    await act(() => vi.advanceTimersByTimeAsync(15_000))

    expect(polls).toHaveLength(1)
  })

  it('keeps showing the transfer in progress when a status check fails', async () => {
    const polls = respondError('get', '/api/wallet/swaps/swap-1', 503)
    const user = setup()
    await reachStatus(user)

    await act(() => vi.advanceTimersByTimeAsync(10_000))

    await waitFor(() => expect(polls.length).toBeGreaterThanOrEqual(2))
    expect(
      screen.getByRole('heading', { name: 'Transfer in progress' })
    ).toBeInTheDocument()
  })

  it.each([
    [
      'FAILED',
      'Transfer failed',
      'The provider reported a failure. Contact the community admin with the order id below.'
    ],
    [
      'EXPIRED',
      'Order expired',
      'The order was closed and we saw no payment for it. If you did pay it, contact the community admin with the order id below.'
    ],
    [
      'CANCELED',
      'Order canceled',
      'The order was closed and we saw no payment for it. If you did pay it, contact the community admin with the order id below.'
    ]
  ])('explains a %s order', async (status, title, body) => {
    respond('get', '/api/wallet/swaps/swap-1', { ...SWAP, status })
    const user = setup()
    await reachStatus(user)

    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(
      await screen.findByRole('heading', { name: title })
    ).toBeInTheDocument()
    expect(screen.getByText(body)).toBeInTheDocument()
    expect(screen.getByText('swap-1')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'View receipt' })).toBeNull()
  })

  it('goes back to the wallet home on Done', async () => {
    const user = setup()
    await reachStatus(user)

    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })
})

describe('CashOutScreen on-chain order', () => {
  const ONCHAIN_SWAP = {
    ...SWAP,
    provider: 'bullbitcoin',
    destination: CBU,
    network: 'bitcoin',
    bolt11: null,
    payinAddress: 'bc1qcashoutdeposit',
    bip21: 'bitcoin:bc1qcashoutdeposit?amount=0.00012345',
    amountSats: 12345,
    expiresAt: '2030-01-01T15:30:00.000Z'
  }

  async function createOnchainOrder(user: User) {
    await fill(user, { destination: CBU })
    await user.click(await screen.findByRole('radio', { name: 'Onchain' }))
    await user.click(screen.getByRole('switch', { name: 'Use payjoin' }))
    await user.click(continueButton())
    await screen.findByText('Waiting for your transaction…')
  }

  it('picks Bull Bitcoin, the only provider that takes on-chain deposits', async () => {
    const user = setup()

    await fill(user, { destination: CBU })
    await user.click(await screen.findByRole('radio', { name: 'Onchain' }))

    expect(
      screen.getByRole('button', { name: /Bull Bitcoin/ })
    ).toHaveAttribute('aria-pressed', 'true')
    const wapu = screen.getByRole('button', { name: /Wapu/ })
    expect(wapu).toBeDisabled()
    expect(wapu).toHaveTextContent('Lightning only')
  })

  it('creates an on-chain order with the payjoin choice and shows the deposit instead of a Pay button', async () => {
    const seen = respond('post', '/api/wallet/swaps/onchain', ONCHAIN_SWAP)
    const user = setup()

    await createOnchainOrder(user)

    expect(seen.map(r => r.body)).toEqual([
      {
        amountArs: 10000,
        destination: CBU,
        holderName: 'Juan Perez',
        payjoin: true
      }
    ])
    expect(screen.getByText('bc1qcashoutdeposit')).toBeInTheDocument()
    expect(screen.getByText('Bull Bitcoin · Onchain')).toBeInTheDocument()
    expect(screen.getByText(/^Send before /)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pay / })).toBeNull()
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })

  it('moves to the transfer status once the provider sees the deposit', async () => {
    respond('post', '/api/wallet/swaps/onchain', ONCHAIN_SWAP)
    respond('get', '/api/wallet/swaps/swap-1', seen =>
      seen.length < 2
        ? ONCHAIN_SWAP
        : { ...ONCHAIN_SWAP, paidAt: '2030-01-01T15:00:00.000Z' }
    )
    const user = setup()
    await createOnchainOrder(user)

    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(
      screen.getByText('Waiting for your transaction…')
    ).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(
      await screen.findByRole('heading', { name: 'Transfer in progress' })
    ).toBeInTheDocument()
  })
})

describe('CashOutScreen USDT order', () => {
  const USDT_QUOTE = '/api/wallet/swaps/usdt/quote'
  const USDT_SWAP = {
    ...SWAP,
    network: 'polygon',
    bolt11: null,
    amountUsdt: 29.3,
    payinAddress: '0xa1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5'
  }

  beforeEach(() => {
    settings = { integration_wapu: 'true' }
  })

  it('does not offer USDT when the community has no Wapu integration', async () => {
    settings = {}
    const user = setup()

    await fill(user)

    expect(
      await screen.findByRole('radio', { name: 'Lightning' })
    ).toBeChecked()
    expect(screen.queryByRole('radio', { name: 'USDT' })).toBeNull()
  })

  it('quotes the amount in USDT for the picked network and leaves only Wapu available', async () => {
    const seen = respond('get', USDT_QUOTE, { usdt: 29.3 })
    const user = setup()

    await fill(user)
    await user.click(await screen.findByRole('radio', { name: 'USDT' }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Wapu/ })).toHaveTextContent(
        '29.3 USDT'
      )
    )
    expect(seen.map(r => r.path)).toEqual([
      `${USDT_QUOTE}?amountArs=10000&network=polygon`
    ])
    const bull = screen.getByRole('button', { name: /Bull Bitcoin/ })
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('No USDT')
  })

  it('blocks the order when the USDT quote fails', async () => {
    respondError('get', USDT_QUOTE, 502)
    const user = setup()

    await fill(user)
    await user.click(await screen.findByRole('radio', { name: 'USDT' }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Wapu/ })).toHaveTextContent(
        'Unavailable'
      )
    )
    expect(continueButton()).toBeDisabled()
  })

  it('creates a USDT order on the chosen network and shows the deposit in USDT', async () => {
    respond('get', USDT_QUOTE, { usdt: 30.1 })
    const seen = respond('post', '/api/wallet/swaps/usdt', {
      ...USDT_SWAP,
      network: 'arbitrum',
      amountUsdt: 30.1
    })
    const user = setup()

    await fill(user)
    await user.click(await screen.findByRole('radio', { name: 'USDT' }))
    await user.click(screen.getByRole('radio', { name: 'Arbitrum' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Wapu/ })).toHaveTextContent(
        '30.1 USDT'
      )
    )
    await user.click(continueButton())

    expect(
      await screen.findByText('Wapu · USDT (Arbitrum)')
    ).toBeInTheDocument()
    expect(seen.map(r => r.body)).toEqual([
      {
        amountArs: 10000,
        destination: ALIAS,
        holderName: 'Juan Perez',
        network: 'arbitrum'
      }
    ])
    expect(screen.getByRole('status')).toHaveTextContent(
      'Watching Arbitrum for your deposit…'
    )
    expect(screen.queryByRole('button', { name: /^Pay / })).toBeNull()
  })

  it('says Wapu received the USDT once the deposit is confirmed', async () => {
    respond('get', USDT_QUOTE, { usdt: 29.3 })
    respond('post', '/api/wallet/swaps/usdt', USDT_SWAP)
    respond('get', '/api/wallet/swaps/swap-1', {
      ...USDT_SWAP,
      paidAt: '2030-01-01T15:00:00.000Z'
    })
    const user = setup()
    await fill(user)
    await user.click(await screen.findByRole('radio', { name: 'USDT' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Wapu/ })).toHaveTextContent(
        '29.3 USDT'
      )
    )
    await user.click(continueButton())
    await screen.findByText('Wapu · USDT (Polygon)')

    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(
      await screen.findByText(
        'Wapu received your USDT. The bank transfer usually lands within minutes.'
      )
    ).toBeInTheDocument()
  })
})

describe('CashOutHeader', () => {
  it('titles the screen and closes back to where the user came from', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<CashOutHeader />)

    expect(
      screen.getByRole('heading', { name: 'Cash out' })
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Go back' }))

    expect(mocks.back).toHaveBeenCalledTimes(1)
  })
})
