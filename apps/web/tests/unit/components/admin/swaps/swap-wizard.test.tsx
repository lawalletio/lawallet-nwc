import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  type SeenRequest
} from '@/tests/helpers/client-hooks'
import {
  ACCOUNT,
  ALIAS,
  BOLT11,
  CBU,
  swapDto
} from '@/tests/helpers/swap-ui-fixtures'

const mocks = vi.hoisted(() => ({ payInvoice: vi.fn() }))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  payInvoice: mocks.payInvoice
}))

import { SwapWizard } from '@/components/admin/swaps/swap-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  clearSwapRecipients,
  swapRecipients
} from '@/lib/client/swap-recipients-store'

const NWC = 'nostr+walletconnect://wallet-of-the-user'
const OLD_NWC = 'nostr+walletconnect://old-wallet-of-the-user'
/** Another account of the same person. */
const OTHER_ALIAS = 'otra.cuenta.mp'
const OTHER_CBU = '0000003100010000000002'
const QUOTE_PATH = '/api/wallet/swaps/quote'
const USDT_QUOTE_PATH = '/api/wallet/swaps/usdt/quote'
const ORDER_PATH = '/api/wallet/swaps'
const PAID_PATH = '/api/wallet/swaps/swap-1/paid'
const ALIAS_PATH = `/api/wallet/alias/${ALIAS}`

const QUOTES = [
  {
    provider: 'bullbitcoin',
    sats: 12_345,
    arsPerBtc: 81_000_000,
    minArs: 5000
  },
  { provider: 'wapu', sats: 12_500, arsPerBtc: 80_000_000, minArs: null }
]

type User = ReturnType<typeof userEvent.setup>

let settings: Record<string, string>
let orders: SeenRequest[]

function setup() {
  const onDone = vi.fn()
  const onBusyChange = vi.fn()
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<SwapWizard onDone={onDone} onBusyChange={onBusyChange} />)
  return { user, onDone, onBusyChange }
}

/** Lets a debounced lookup or quote go out. */
const debounce = () => act(() => vi.advanceTimersByTimeAsync(600))

const destinationInput = () =>
  screen.getByRole('combobox', { name: 'Alias, CBU or CVU' })
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const provider = (name: RegExp) => screen.findByRole('button', { name })

/** Resolves the alias and moves to the amount step. */
async function reachAmount(user: User, destination = ALIAS) {
  await user.type(destinationInput(), destination)
  await debounce()
  await screen.findByLabelText('Verified holder')
  await user.click(button('Continue'))
  await screen.findByRole('heading', { name: 'How many pesos?' })
}

async function typeAmount(user: User, amount: string) {
  await user.type(screen.getByLabelText('Amount in ARS'), amount)
  await debounce()
}

/** Picks Wapu for 10.000 ARS and opens the review, which creates the order. */
async function reachReview(user: User) {
  await reachAmount(user)
  await typeAmount(user, '10000')
  await user.click(await provider(/Wapu/))
  await user.click(button('Review'))
  await screen.findByRole('heading', { name: 'Review & send' })
}

const sendButton = () =>
  screen.findByRole('button', { name: 'Send 12,500 sats' })

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  clearApiCache()
  clearSwapRecipients()
  resetHarness()
  settings = { integration_alias: 'true', integration_wapu: 'true' }
  respond('get', '/api/settings', () => settings)
  respond('get', ALIAS_PATH, ACCOUNT)
  respond('get', QUOTE_PATH, QUOTES)
  // The default goes last, so that no other wallet can stand in for it.
  respond('get', '/api/remote-wallets', [
    { id: 'w-ln', name: 'Lnd node', type: 'LND', isDefault: false },
    { id: 'w-old', name: 'Old wallet', type: 'NWC', isDefault: false },
    { id: 'w-main', name: 'Main wallet', type: 'NWC', isDefault: true }
  ])
  respond('get', '/api/remote-wallets/w-old/balance', { balanceSats: 40_000 })
  respond('get', '/api/remote-wallets/w-old/connection-string', {
    connectionString: OLD_NWC
  })
  respond('get', '/api/remote-wallets/w-main/balance', { balanceSats: 50_000 })
  respond('get', '/api/remote-wallets/w-main/connection-string', {
    connectionString: NWC
  })
  // The order echoes the provider it was asked for.
  orders = respond('post', ORDER_PATH, seen =>
    swapDto({
      provider: (seen.at(-1)!.body as { provider: 'wapu' }).provider,
      destination: CBU
    })
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('SwapWizard recipient', () => {
  it('rejects a destination that is neither a CBU/CVU nor an alias, without looking it up', async () => {
    const lookups = respond('get', '/api/wallet/alias/abc', ACCOUNT)
    const { user } = setup()

    await user.type(destinationInput(), 'abc')
    await debounce()

    expect(
      screen.getByText(/A CBU\/CVU has 22 digits; an alias has 6–20 letters/)
    ).toBeInTheDocument()
    expect(destinationInput()).toBeInvalid()
    expect(button('Continue')).toBeDisabled()
    expect(lookups).toHaveLength(0)
  })

  it('shows the verified account behind the alias before letting the user continue', async () => {
    const lookups = respond('get', ALIAS_PATH, ACCOUNT)
    const { user } = setup()
    expect(button('Continue')).toBeDisabled()

    await user.type(destinationInput(), ALIAS)
    await debounce()

    expect(await screen.findByText('Juan Perez')).toBeInTheDocument()
    expect(
      screen.getByText('DNI 12.345.678 · Mercado Pago')
    ).toBeInTheDocument()
    expect(screen.getByText(CBU)).toBeInTheDocument()
    expect(lookups).toHaveLength(1)
    expect(button('Continue')).toBeEnabled()
  })

  it('stops showing the account found once the alias is edited', async () => {
    const { user } = setup()
    await user.type(destinationInput(), ALIAS)
    await debounce()
    await screen.findByText('Juan Perez')

    await user.type(destinationInput(), 'x')

    expect(screen.queryByText('Juan Perez')).toBeNull()
    expect(button('Continue')).toBeDisabled()
  })

  it('does not continue to an account the lookup cannot find', async () => {
    respondError('get', ALIAS_PATH, 404, 'No account behind that alias')
    const { user } = setup()

    await user.type(destinationInput(), ALIAS)
    await debounce()

    expect(
      await screen.findByText('No account behind that alias')
    ).toBeInTheDocument()
    expect(button('Continue')).toBeDisabled()
  })

  it('asks for the holder name when the community has no alias lookup', async () => {
    settings = {}
    const lookups = respond('get', ALIAS_PATH, ACCOUNT)
    const { user } = setup()
    await screen.findByLabelText('Account holder')

    await user.type(destinationInput(), ALIAS)
    await debounce()
    expect(button('Continue')).toBeDisabled()

    await user.type(screen.getByLabelText('Account holder'), ' Ana Gomez ')
    await user.click(button('Continue'))

    expect(await screen.findByText('Ana Gomez')).toBeInTheDocument()
    expect(screen.getByText(ALIAS)).toBeInTheDocument()
    expect(lookups).toHaveLength(0)

    // An unresolved alias cannot go through the provider that needs a CBU.
    await typeAmount(user, '10000')
    const bull = await provider(/Bull Bitcoin/)
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Needs a CBU/CVU')

    await user.click(button('Review'))
    await waitFor(() => expect(orders).toHaveLength(1))
    expect(orders[0].body).toEqual({
      amountArs: 10000,
      destination: ALIAS,
      holderName: 'Ana Gomez',
      provider: 'wapu'
    })
  })

  it('remembers the account once the user continues with it', async () => {
    const { user } = setup()

    await reachAmount(user)

    expect(
      JSON.parse(localStorage.getItem('lawallet-swap-recipients') ?? '[]')
    ).toEqual([expect.objectContaining({ cvu: CBU, alias: ALIAS })])
  })

  it('goes straight to the amount when a saved account is picked', async () => {
    swapRecipients.remember(ACCOUNT)
    const { user } = setup()

    await user.click(await screen.findByRole('option', { name: /Juan Perez/ }))

    expect(
      await screen.findByRole('heading', { name: 'How many pesos?' })
    ).toBeInTheDocument()
    expect(screen.getByText('Juan Perez')).toBeInTheDocument()
  })

  it('returns to the recipient with Back, keeping what was typed', async () => {
    const { user } = setup()
    await reachAmount(user)

    await user.click(button('Back'))

    expect(destinationInput()).toHaveValue(ALIAS)
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })
})

describe('SwapWizard amount and quote', () => {
  it('quotes the typed amount and shows what each provider charges', async () => {
    // Listed dearest first: the order of the answer must not decide.
    const quotes = respond('get', QUOTE_PATH, [QUOTES[1], QUOTES[0]])
    const { user } = setup()
    await reachAmount(user)
    expect(screen.queryByText('Provider')).toBeNull()
    expect(button('Review')).toBeDisabled()

    await typeAmount(user, '10000')

    const bull = await provider(/Bull Bitcoin/)
    expect(bull).toHaveTextContent('1 sat = 0,8100 ARS')
    expect(bull).toHaveTextContent('≈ 12,345 sats')
    const wapu = button(/Wapu/)
    expect(wapu).toHaveTextContent('1 sat = 0,8000 ARS · arrives in 5–120 min')
    expect(wapu).toHaveTextContent('≈ 12,500 sats')
    expect(quotes.map(q => q.path)).toEqual([`${QUOTE_PATH}?amountArs=10000`])

    // The cheapest provider is preselected.
    expect(bull).toHaveAttribute('aria-pressed', 'true')
    expect(wapu).toHaveAttribute('aria-pressed', 'false')
    expect(button('Review')).toBeEnabled()
  })

  it('does not offer the prices of the previous amount', async () => {
    const { user } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')
    await provider(/Wapu/)

    await user.click(button('20.000'))

    expect(screen.queryByRole('button', { name: /Wapu/ })).toBeNull()
    expect(button('Review')).toBeDisabled()
  })

  it('keeps letters typed with the amount in sight and does not go on with it', async () => {
    respond('get', QUOTE_PATH, QUOTES)
    const { user } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')
    await provider(/Wapu/)

    await user.type(screen.getByLabelText('Amount in ARS'), 'x')

    const field = screen.getByLabelText('Amount in ARS')
    expect(field).toHaveValue('10000x')
    expect(field).toBeInvalid()
    expect(button('Review')).toBeDisabled()
  })

  // Pesos are written with a dot for thousands and a comma for decimals, as on
  // the chips of this very screen.
  it.each([
    ['20.000', 20000],
    ['10000,50', 10000.5]
  ])('quotes %s pesos as the person wrote it', async (typed, amountArs) => {
    const quotes = respond('get', QUOTE_PATH, QUOTES)
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, typed)

    await provider(/Wapu/)
    expect(quotes.at(-1)!.path).toBe(`${QUOTE_PATH}?amountArs=${amountArs}`)
  })

  it('fills a round amount from its chip', async () => {
    const quotes = respond('get', QUOTE_PATH, QUOTES)
    const { user } = setup()
    await reachAmount(user)

    await user.click(button('20.000'))
    await debounce()

    expect(screen.getByLabelText('Amount in ARS')).toHaveValue('20000')
    expect(button('20.000')).toHaveAttribute('aria-pressed', 'true')
    await provider(/Wapu/)
    expect(quotes.at(-1)!.path).toBe(`${QUOTE_PATH}?amountArs=20000`)
  })

  it('blocks a provider whose minimum is above the amount', async () => {
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, '3000')

    const bull = await provider(/Bull Bitcoin/)
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Minimum 5.000 ARS')
    expect(button(/Wapu/)).toHaveAttribute('aria-pressed', 'true')
    expect(button('Review')).toBeEnabled()
  })

  it('cannot review an amount no provider accepts', async () => {
    respond('get', QUOTE_PATH, [
      QUOTES[0],
      { provider: 'wapu', sats: null, arsPerBtc: null, minArs: null }
    ])
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, '3000')

    expect(await provider(/Wapu/)).toHaveTextContent('Unavailable right now')
    expect(button(/Bull Bitcoin/)).toBeDisabled()
    expect(button('Review')).toBeDisabled()
    await user.click(button('Review'))
    expect(orders).toHaveLength(0)
  })

  it('blocks a provider that answered the quote with an error', async () => {
    respond('get', QUOTE_PATH, [
      { ...QUOTES[0], error: 'upstream timeout' },
      QUOTES[1]
    ])
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, '10000')

    const bull = await provider(/Bull Bitcoin/)
    expect(bull).toBeDisabled()
    expect(bull).toHaveTextContent('Unavailable right now')
    expect(button(/Wapu/)).toHaveAttribute('aria-pressed', 'true')
  })

  it('says no provider is available when the quote request fails', async () => {
    respondError('get', QUOTE_PATH, 500)
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, '10000')

    expect(
      await screen.findByText('No provider is available right now.')
    ).toBeInTheDocument()
    expect(button('Review')).toBeDisabled()
  })
})

describe('SwapWizard review', () => {
  it('locks the order with the picked provider and shows it before anything is paid', async () => {
    respond('post', ORDER_PATH, seen => {
      orders.push(seen.at(-1)!)
      return swapDto({
        destination: CBU,
        expiresAt: new Date(Date.now() + 900_000).toISOString()
      })
    })
    const { user } = setup()

    await reachReview(user)

    const summary = (await screen.findByText('They receive')).closest('dl')!
    expect(orders).toHaveLength(1)
    expect(orders[0].body).toEqual({
      amountArs: 10000,
      destination: CBU,
      holderName: 'Juan Perez',
      provider: 'wapu'
    })
    expect(summary).toHaveTextContent('They receive10.000 ARS')
    expect(summary).toHaveTextContent('You pay12,500 sats')
    expect(summary).toHaveTextContent('Rate (sats/ARS)1 sat = 0,8000 ARS')
    expect(summary).toHaveTextContent('ProviderWapu')
    expect(summary).toHaveTextContent('Paid viaLightning')
    expect(summary).toHaveTextContent('Estimated arrival5–120 min')
    expect(screen.getByText(/Rate locked until/)).toBeInTheDocument()
    expect(
      screen.getByText('Wapu converts your sats and wires the pesos.')
    ).toBeInTheDocument()
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })

  it('cannot send while the order is still being created', async () => {
    let release!: (value: ReturnType<typeof swapDto>) => void
    const pending = new Promise<ReturnType<typeof swapDto>>(
      resolve => (release = resolve)
    )
    server.use(
      http.post(`*${ORDER_PATH}`, async () => HttpResponse.json(await pending))
    )
    const { user } = setup()

    await reachReview(user)

    expect(screen.getByText(/Locking the rate with Wapu/)).toBeInTheDocument()
    expect(button('Send')).toBeDisabled()

    release(swapDto({ destination: CBU }))
    expect(await sendButton()).toBeEnabled()
  })

  it('keeps an order already created when the user goes back and forth', async () => {
    const { user } = setup()
    await reachReview(user)
    await sendButton()

    await user.click(button('Back'))
    await user.click(button('Review'))
    await sendButton()
    await debounce()

    expect(orders).toHaveLength(1)
  })

  it('creates a new order when the amount changes, and never offers to pay the old one', async () => {
    const { user } = setup()
    await reachReview(user)
    await sendButton()
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    const bodies: unknown[] = []
    server.use(
      http.post(`*${ORDER_PATH}`, async ({ request }) => {
        bodies.push(await request.json())
        await gate
        return HttpResponse.json(
          swapDto({ id: 'swap-2', amountSats: 25_000, destination: CBU })
        )
      })
    )

    await user.click(button('Back'))
    await user.click(button('20.000'))
    await debounce()
    await user.click(await provider(/Wapu/))
    await user.click(button('Review'))

    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ amountArs: 20000 })
    expect(button('Send')).toBeDisabled()

    release()
    expect(
      await screen.findByRole('button', { name: 'Send 25,000 sats' })
    ).toBeEnabled()
  })

  /** Goes back from the review; the next order is `swap-2`, of 13,000 sats. */
  async function backWithANewOrderWaiting(user: User, path = ORDER_PATH) {
    await sendButton()
    const next = respond(
      'post',
      path,
      swapDto({ id: 'swap-2', amountSats: 13_000, bolt11: 'lnbc130u1second' })
    )
    await user.click(button('Back'))
    return next
  }

  it('orders again for the new recipient after going back to change it', async () => {
    respond('get', `/api/wallet/alias/${OTHER_ALIAS}`, {
      ...ACCOUNT,
      cvu: OTHER_CBU,
      alias: OTHER_ALIAS
    })
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    respond('post', '/api/wallet/swaps/swap-2/paid', swapDto())
    const { user, onDone } = setup()
    await reachReview(user)
    const next = await backWithANewOrderWaiting(user)
    await user.click(button('Back'))
    await user.clear(destinationInput())
    await user.type(destinationInput(), OTHER_ALIAS)
    await debounce()
    await screen.findByText(OTHER_CBU)
    await user.click(button('Continue'))
    await debounce()
    await user.click(await provider(/Wapu/))
    await user.click(button('Review'))

    await user.click(
      await screen.findByRole('button', { name: 'Send 13,000 sats' })
    )

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-2')
    )
    expect(next.map(o => o.body)).toEqual([
      expect.objectContaining({ destination: OTHER_CBU })
    ])
    expect(mocks.payInvoice.mock.calls.map(c => c[1])).toEqual([
      'lnbc130u1second'
    ])
  })

  it('orders again when the provider changes', async () => {
    const { user } = setup()
    await reachReview(user)
    const next = await backWithANewOrderWaiting(user)

    await user.click(await provider(/Bull Bitcoin/))
    await user.click(button('Review'))

    expect(
      await screen.findByRole('button', { name: 'Send 13,000 sats' })
    ).toBeEnabled()
    expect(next.map(o => o.body)).toEqual([
      expect.objectContaining({ provider: 'bullbitcoin' })
    ])
  })

  it('orders again when the way to pay changes', async () => {
    const { user } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')
    await user.click(await provider(/Bull Bitcoin/))
    await user.click(button('Review'))
    const next = await backWithANewOrderWaiting(
      user,
      '/api/wallet/swaps/onchain'
    )

    await user.click(await screen.findByRole('radio', { name: 'On-chain' }))
    await provider(/Bull Bitcoin/)
    await user.click(button('Review'))

    await waitFor(() => expect(next).toHaveLength(1))
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull()
  })

  it('shows the provider error instead of an order and retries on request', async () => {
    const failed = respondError(
      'post',
      ORDER_PATH,
      502,
      'Wapu rejected the order: daily limit reached'
    )
    const { user } = setup()

    await reachReview(user)

    expect(
      await screen.findByText('Wapu rejected the order: daily limit reached')
    ).toBeInTheDocument()
    expect(failed).toHaveLength(1)
    expect(button('Send')).toBeDisabled()
    expect(screen.queryByText('They receive')).toBeNull()

    const retried = respond('post', ORDER_PATH, swapDto({ destination: CBU }))
    await user.click(button('Try again'))

    expect(await sendButton()).toBeEnabled()
    expect(retried).toHaveLength(1)
  })

  it('refuses to send from a wallet that holds less than the order', async () => {
    respond('get', '/api/remote-wallets/w-main/balance', { balanceSats: 100 })
    const { user } = setup()

    await reachReview(user)

    expect(
      await screen.findByText('Balance: 100 sats — not enough for this swap')
    ).toBeInTheDocument()
    expect(await sendButton()).toBeDisabled()
  })

  it('hands an order paid by QR to the tracker without paying from here', async () => {
    respond('get', '/api/remote-wallets', [])
    const { user, onDone } = setup()

    await reachReview(user)
    expect(
      await screen.findByRole('link', {
        name: 'Open invoice in a Lightning wallet'
      })
    ).toHaveAttribute('href', `lightning:${BOLT11}`)

    await user.click(button('Track order'))

    expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })
})

describe('SwapWizard payment', () => {
  it('pays the locked order once and hands it to the tracker', async () => {
    let settlePayment!: (value: { preimage: string }) => void
    mocks.payInvoice.mockReturnValue(
      new Promise(resolve => (settlePayment = resolve))
    )
    const paid = respond('post', PAID_PATH, swapDto())
    const { user, onDone, onBusyChange } = setup()
    await reachReview(user)

    await user.click(await sendButton())

    // In flight: nothing left to press, and the host is told not to close.
    expect(await screen.findByText('Sending with Wapu')).toBeInTheDocument()
    expect(screen.getByText('Connecting to Main wallet')).toBeInTheDocument()
    expect(
      screen.getByText('Paying 12,500 sats over Lightning')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    expect(onBusyChange).toHaveBeenLastCalledWith(true)
    expect(onDone).not.toHaveBeenCalled()

    await waitFor(() => expect(mocks.payInvoice).toHaveBeenCalled())
    settlePayment({ preimage: 'pre-1' })

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    )
    expect(mocks.payInvoice).toHaveBeenCalledExactlyOnceWith(
      NWC,
      BOLT11,
      undefined,
      expect.objectContaining({
        walletId: 'w-main',
        orderId: 'swap-1',
        again: []
      })
    )
    expect(paid.map(p => p.body)).toEqual([{ preimage: 'pre-1' }])
    expect(orders).toHaveLength(1)
  })

  it('counts the payment as made when only the proof is refused', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    const refused = respondError('post', PAID_PATH, 500, 'Something broke')
    const { user, onDone } = setup()
    await reachReview(user)

    await user.click(await sendButton())

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    )
    expect(refused).toHaveLength(1)
    expect(screen.queryByText('Payment failed.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(mocks.payInvoice).toHaveBeenCalledOnce()
  })

  it('pays from the wallet the user picks, among those that can pay', async () => {
    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-1', feesPaidSats: 0 })
    respond('post', PAID_PATH, swapDto())
    const { user, onDone } = setup()
    await reachReview(user)
    await sendButton()

    await user.click(screen.getByRole('combobox'))
    await screen.findByRole('option', { name: /Main wallet/ })
    expect(screen.queryByRole('option', { name: /Lnd node/ })).toBeNull()
    await user.click(screen.getByRole('option', { name: /Old wallet/ }))
    await user.click(await sendButton())

    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(mocks.payInvoice.mock.calls.map(c => c.slice(0, 2))).toEqual([
      [OLD_NWC, BOLT11]
    ])
  })

  it('pays the invoice of the order with the browser extension', async () => {
    respond('get', '/api/remote-wallets', [])
    // The receipt of an invoice without a readable hash is only checked for shape.
    const preimage = 'ab'.repeat(32)
    const sendPayment = vi.fn(async () => ({ preimage }))
    vi.stubGlobal('webln', { enable: async () => {}, sendPayment })
    const paid = respond('post', PAID_PATH, swapDto())
    const { user, onDone } = setup()
    await reachReview(user)

    await user.click(await sendButton())

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    )
    expect(sendPayment).toHaveBeenCalledExactlyOnceWith(BOLT11)
    expect(paid.map(p => p.body)).toEqual([{ preimage }])
  })

  it('shows why the wallet refused and retries the same order, not a new one', async () => {
    mocks.payInvoice.mockRejectedValueOnce(new Error('Insufficient balance'))
    const paid = respond('post', PAID_PATH, swapDto())
    const { user, onDone, onBusyChange } = setup()
    await reachReview(user)

    await user.click(await sendButton())

    expect(
      await screen.findByRole('heading', { name: 'Payment failed.' })
    ).toBeInTheDocument()
    expect(screen.getByText('Insufficient balance')).toBeInTheDocument()
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
    expect(paid).toHaveLength(0)
    expect(onDone).not.toHaveBeenCalled()

    mocks.payInvoice.mockResolvedValue({ preimage: 'pre-2', feesPaidSats: 0 })
    await user.click(button('Try again'))
    await user.click(await sendButton())

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    )
    expect(orders).toHaveLength(1)
    expect(mocks.payInvoice).toHaveBeenNthCalledWith(
      2,
      NWC,
      BOLT11,
      undefined,
      expect.objectContaining({
        walletId: 'w-main',
        orderId: 'swap-1',
        again: []
      })
    )
  })

  it('lets the user check the order instead of retrying after a failure', async () => {
    mocks.payInvoice.mockRejectedValue(new Error('Insufficient balance'))
    const { user, onDone } = setup()
    await reachReview(user)

    await user.click(await sendButton())
    await user.click(
      await screen.findByRole('button', { name: 'Check status' })
    )

    expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    expect(mocks.payInvoice).toHaveBeenCalledOnce()
  })
})

describe('SwapWizard deposits', () => {
  it('orders an on-chain swap through Bull Bitcoin with payjoin and waits for the deposit', async () => {
    const onchain = respond(
      'post',
      '/api/wallet/swaps/onchain',
      swapDto({
        provider: 'bullbitcoin',
        network: 'bitcoin',
        destination: CBU,
        bolt11: null,
        payinAddress: 'bc1qorderdeposit',
        bip21: 'bitcoin:bc1qorderdeposit?amount=0.000125&pj=https://pj.example'
      })
    )
    const { user, onDone } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')

    await user.click(screen.getByRole('radio', { name: 'On-chain' }))
    const wapu = await provider(/Wapu/)
    expect(wapu).toBeDisabled()
    expect(wapu).toHaveTextContent('Lightning only')
    await user.click(screen.getByRole('switch', { name: 'Use payjoin' }))
    await user.click(button('Review'))

    expect(await screen.findByText('bc1qorderdeposit')).toBeInTheDocument()
    expect(screen.getByText('Payjoin enabled')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Bull Bitcoin converts your sats and wires the pesos once your deposit is seen.'
      )
    ).toBeInTheDocument()
    expect(onchain.map(o => o.body)).toEqual([
      {
        amountArs: 10000,
        destination: CBU,
        holderName: 'Juan Perez',
        payjoin: true
      }
    ])
    expect(orders).toHaveLength(0)

    await user.click(button('I’ve sent it'))
    expect(onDone).toHaveBeenCalledExactlyOnceWith('swap-1')
    expect(mocks.payInvoice).not.toHaveBeenCalled()
  })

  it('prices a USDT swap in USDT and orders it on the chosen network', async () => {
    const usdtQuotes = respond('get', USDT_QUOTE_PATH, {
      usdt: 8,
      arsPerUsdt: 1250
    })
    const usdtOrders = respond(
      'post',
      '/api/wallet/swaps/usdt',
      swapDto({
        network: 'polygon',
        destination: CBU,
        amountSats: 0,
        amountUsdt: 8,
        bolt11: null,
        payinAddress: '0x' + 'a1b2c3d4e5'.repeat(4)
      })
    )
    const { user } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')

    await user.click(screen.getByRole('radio', { name: 'USDT' }))

    const wapu = await provider(/Wapu/)
    await waitFor(() => expect(wapu).toHaveTextContent('≈ 8 USDT'))
    expect(wapu).toHaveTextContent('1 USDT = 1.250 ARS · arrives in 5–120 min')
    expect(button(/Bull Bitcoin/)).toHaveTextContent('No USDT pay-in')
    expect(usdtQuotes.at(-1)!.path).toBe(
      `${USDT_QUOTE_PATH}?amountArs=10000&network=polygon`
    )

    await user.click(button('Review'))

    const summary = (await screen.findByText('They receive')).closest('dl')!
    expect(summary).toHaveTextContent('You pay8 USDT')
    expect(summary).toHaveTextContent('Rate1 USDT = 1.250 ARS')
    expect(summary).toHaveTextContent('Paid viaUSDT · Polygon')
    expect(usdtOrders.map(o => o.body)).toEqual([
      {
        amountArs: 10000,
        destination: CBU,
        holderName: 'Juan Perez',
        network: 'polygon'
      }
    ])
    expect(button('I’ve sent it')).toBeEnabled()
  })

  it('cannot review a USDT swap whose price could not be fetched', async () => {
    respondError('get', USDT_QUOTE_PATH, 502, 'Wapu is down')
    const { user } = setup()
    await reachAmount(user)
    await typeAmount(user, '10000')

    await user.click(screen.getByRole('radio', { name: 'USDT' }))

    const wapu = await provider(/Wapu/)
    await waitFor(() => expect(wapu).toHaveTextContent('Unavailable right now'))
    expect(button('Review')).toBeDisabled()
  })

  it('offers no USDT pay-in when the community has not enabled it', async () => {
    settings = { integration_alias: 'true' }
    const { user } = setup()
    await reachAmount(user)

    await typeAmount(user, '10000')

    await provider(/Wapu/)
    expect(screen.getByRole('radio', { name: 'On-chain' })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'USDT' })).toBeNull()
  })
})
