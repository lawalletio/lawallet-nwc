import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import { server } from '@/tests/mocks/server'
import { settle } from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'

// Same boundaries as send-preview-step.test.tsx, with a wallet and exchange
// rates that can change per test.
const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  me: null as { effectiveNwcString: string | null; nwcString: string } | null,
  freshMe: vi.fn(),
  rates: null as Record<string, number> | null,
  quotePayment: vi.fn(),
  payQuotedInvoice: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: mocks.replace })
}))

vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/lib/client/payment-destinations', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/lib/client/payment-destinations')
  >()),
  rememberPaymentDestination: vi.fn()
}))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.me,
    loading: false,
    error: null,
    refetch: async () => undefined
  }),
  invalidateApiPath: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient: { get: mocks.freshMe } })
}))

vi.mock('@/lib/client/use-yadio-ticker', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/use-yadio-ticker')>()),
  useYadioRates: () => ({
    rates: mocks.rates,
    btcUsd: null,
    fetchedAt: null,
    loading: false,
    error: null
  })
}))

vi.mock('@/lib/client/nwc', () => ({
  quotePayment: mocks.quotePayment,
  payQuotedInvoice: mocks.payQuotedInvoice
}))

import { SendPreviewStep } from '@/components/wallet/send/preview-step'
import {
  __resetContactsCacheForTests,
  contactsActions
} from '@/lib/client/contacts-store'
import {
  __resetCurrenciesCacheForTests,
  currenciesActions
} from '@/lib/client/currencies-store'
import { rememberPaymentDestination } from '@/lib/client/payment-destinations'
import { PaymentInputError, type PaymentQuote } from '@/lib/client/nwc/pay'
import {
  resetAllFlows,
  sendActions,
  useSendFlow
} from '@/lib/client/wallet-flow-store'

const NWC = 'nostr+walletconnect://test'
const WALLET = { effectiveNwcString: NWC, nwcString: NWC }
const ADDRESS = 'satoshi@example.com'
const INVOICE = signedInvoice({ sats: 1000 })

function quote(overrides: Partial<PaymentQuote> = {}): PaymentQuote {
  return {
    paymentRequest: INVOICE.bolt11,
    amountSats: 1000,
    expiresAt: null,
    feeSats: null,
    feeQuoteStatus: 'unavailable',
    feeQuoteMessage: 'Fees arrive with settlement.',
    comment: null,
    ...overrides
  }
}

function toAddress() {
  sendActions.setRecipient({
    raw: ADDRESS,
    destination: {
      kind: 'lnurl-pay',
      address: ADDRESS,
      username: 'satoshi',
      host: 'example.com',
      lnurlpUrl: 'https://example.com/.well-known/lnurlp/satoshi'
    }
  })
  sendActions.setAmount(1000)
}

function toInvoice() {
  sendActions.setRecipient({
    raw: INVOICE.bolt11,
    destination: {
      kind: 'invoice',
      bolt11: INVOICE.bolt11,
      amountSats: 1000,
      description: 'Two coffees',
      paymentHash: INVOICE.paymentHash,
      expiresAt: null
    }
  })
  sendActions.setAmount(1000)
}

/** A payment whose answer the test decides when to deliver. */
function pendingPayment() {
  let succeed: (value: {
    preimage: string
    feesPaidSats: number
  }) => void = () => undefined
  let fail: (reason: Error) => void = () => undefined
  mocks.payQuotedInvoice.mockReturnValue(
    new Promise((resolve, reject) => {
      succeed = resolve
      fail = reject
    })
  )
  return {
    succeed: () => succeed({ preimage: 'ab', feesPaidSats: 2 }),
    fail: (reason: string) => fail(new Error(reason))
  }
}

function Receipt() {
  const { result } = useSendFlow()
  return <output aria-label="receipt">{JSON.stringify(result)}</output>
}

function receipt() {
  return JSON.parse(
    screen.getByRole('status', { name: 'receipt' }).textContent ?? 'null'
  )
}

function line(label: string) {
  return within(screen.getByText(label).parentElement as HTMLElement)
}

async function payButton() {
  return screen.findByRole('button', { name: /Pay 1,000 sats/ })
}

beforeEach(() => {
  window.localStorage.clear()
  __resetContactsCacheForTests()
  __resetCurrenciesCacheForTests()
  resetAllFlows()
  vi.clearAllMocks()
  mocks.me = WALLET
  mocks.rates = null
  mocks.freshMe.mockResolvedValue(WALLET)
  mocks.quotePayment.mockResolvedValue(quote())
  mocks.payQuotedInvoice.mockResolvedValue({ preimage: 'ab', feesPaidSats: 2 })
  // The recipient has no Nostr profile behind the address.
  server.use(
    // `all`, because the browser asks permission (OPTIONS) before the GET.
    http.all(
      'https://example.com/*',
      () => new HttpResponse(null, { status: 404 })
    )
  )
})

describe('SendPreviewStep · what is shown before paying', () => {
  it('goes back to the recipient step when there is nothing to preview', () => {
    render(<SendPreviewStep />)

    expect(mocks.replace).toHaveBeenCalledWith('/wallet/send')
    expect(screen.queryByRole('button', { name: /Pay/ })).toBeNull()
  })

  it('shows the amount, the recipient and that the wallet charges the fee on settlement', async () => {
    toAddress()
    render(<SendPreviewStep />)

    await payButton()
    expect(screen.getByText('Sending')).toBeInTheDocument()
    expect(screen.getByText('1,000')).toBeInTheDocument()
    expect(screen.getByText('satoshi')).toBeInTheDocument()
    expect(screen.getByText(ADDRESS)).toBeInTheDocument()
    expect(line('Type').getByText('Lightning address')).toBeInTheDocument()
    expect(screen.getByText('Ready')).toBeInTheDocument()
    expect(line('Amount').getByText('1,000 sats')).toBeInTheDocument()
    expect(
      line('Network fee').getByText('Not quoted by wallet')
    ).toBeInTheDocument()
    expect(line('Total').getByText('1,000 sats + fee')).toBeInTheDocument()
    expect(
      screen.getByText(
        'NWC returns routing fees only after pay_invoice settles.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText('Note')).toBeNull()
  })

  it('adds a quoted fee to the total', async () => {
    toAddress()
    mocks.quotePayment.mockResolvedValue(quote({ feeSats: 3 }))
    render(<SendPreviewStep />)

    await payButton()
    expect(line('Network fee').getByText('3 sats')).toBeInTheDocument()
    expect(line('Total').getByText('1,003 sats')).toBeInTheDocument()
    expect(
      screen.queryByText(
        'NWC returns routing fees only after pay_invoice settles.'
      )
    ).toBeNull()
  })

  it('shows the amount the invoice actually asks for when it differs from what was typed', async () => {
    toAddress()
    mocks.quotePayment.mockResolvedValue(quote({ amountSats: 1001 }))
    render(<SendPreviewStep />)

    expect(
      await screen.findByRole('button', { name: /Pay 1,001 sats/ })
    ).toBeEnabled()
    expect(line('Amount').getByText('1,001 sats')).toBeInTheDocument()
  })

  it('cannot be paid while the quote is still being prepared', async () => {
    const user = userEvent.setup()
    toAddress()
    mocks.quotePayment.mockReturnValue(new Promise(() => undefined))
    render(<SendPreviewStep />)

    expect(
      screen.getByRole('button', { name: /Quoting payment/ })
    ).toBeDisabled()
    expect(screen.getByText('Quoting')).toBeInTheDocument()
    expect(line('Network fee').getByText('Quoting...')).toBeInTheDocument()

    await user.keyboard('{Enter}')
    await settle()
    expect(mocks.payQuotedInvoice).not.toHaveBeenCalled()
  })

  it('shows why a quote failed and cannot be paid', async () => {
    const user = userEvent.setup()
    toAddress()
    mocks.quotePayment.mockRejectedValue(new Error('Recipient is offline'))
    render(<SendPreviewStep />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Recipient is offline'
    )
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(line('Network fee').getByText('Unavailable')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Quote unavailable/ })
    ).toBeDisabled()

    await user.keyboard('{Enter}')
    await settle()
    expect(mocks.payQuotedInvoice).not.toHaveBeenCalled()
  })

  it('explains an unsupported recipient in the wallet’s own words', async () => {
    sendActions.setRecipient({
      raw: 'npub1example',
      destination: { kind: 'npub', npub: 'npub1example' }
    })
    sendActions.setAmount(21)
    mocks.quotePayment.mockRejectedValue(
      new PaymentInputError('npubUnsupported', 'raw helper text')
    )
    render(<SendPreviewStep />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Zaps to npubs are not supported yet'
    )
    expect(line('Type').getByText('Nostr zap')).toBeInTheDocument()
    expect(screen.getByText('Nostr profile')).toBeInTheDocument()
  })

  it('describes an invoice as an invoice', async () => {
    toInvoice()
    render(<SendPreviewStep />)

    await payButton()
    expect(screen.getAllByText('Lightning invoice')).toHaveLength(2)
    expect(mocks.quotePayment).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'invoice' }),
      1000,
      undefined
    )
  })

  it('prefers the name the recipient publishes, then a saved contact’s name', async () => {
    toAddress()
    sendActions.setRecipient({
      raw: ADDRESS,
      destination: {
        kind: 'lnurl-pay',
        address: ADDRESS,
        username: 'satoshi',
        host: 'example.com',
        lnurlpUrl: 'https://example.com/.well-known/lnurlp/satoshi'
      },
      profile: { name: 'Satoshi N.' }
    })
    const { unmount } = render(<SendPreviewStep />)
    await payButton()
    expect(screen.getByText('Satoshi N.')).toBeInTheDocument()
    unmount()

    contactsActions.upsertRecent({
      lightningAddress: ADDRESS,
      name: 'Sato',
      displayName: 'My friend Sato',
      profileFetchedAt: Date.now()
    })
    render(<SendPreviewStep />)

    expect(await screen.findByText('My friend Sato')).toBeInTheDocument()
  })

  it('shows what the payment is worth in the user’s other currencies', async () => {
    toAddress()
    mocks.rates = { USD: 65_000, ARS: 80_000_000 }
    currenciesActions.add('BTC')
    render(<SendPreviewStep />)

    await payButton()
    // 1,000 sats at 65,000 USD and 80,000,000 ARS per bitcoin.
    expect(screen.getByText(/≈ 0\.65 USD/)).toBeInTheDocument()
    expect(screen.getByText(/· 800 ARS/)).toBeInTheDocument()
    expect(screen.getByText(/· 0\.00001 BTC/)).toBeInTheDocument()
  })

  it('shows a placeholder instead of a wrong value while rates are unknown', async () => {
    toAddress()
    render(<SendPreviewStep />)

    await payButton()
    expect(screen.getByText(/≈ \.\.\. USD/)).toBeInTheDocument()
  })
})

describe('SendPreviewStep · confirming', () => {
  it('pays the quoted invoice once and opens the receipt', async () => {
    const user = userEvent.setup()
    toAddress()
    render(
      <>
        <Receipt />
        <SendPreviewStep />
      </>
    )

    await user.click(await payButton())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/send/summary')
    )
    expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1)
    expect(mocks.payQuotedInvoice).toHaveBeenCalledWith(
      NWC,
      expect.objectContaining({ paymentRequest: INVOICE.bolt11 }),
      expect.objectContaining({ destination: ADDRESS })
    )
    expect(receipt()).toMatchObject({
      preimage: 'ab',
      feesPaidSats: 2,
      amountSats: 1000,
      recipient: 'satoshi',
      destination: ADDRESS,
      paymentHash: INVOICE.paymentHash,
      comment: null
    })
    expect(mocks.toast.error).not.toHaveBeenCalled()
    // The history finds the address again by the payment hash.
    expect(rememberPaymentDestination).toHaveBeenCalledWith(
      INVOICE.paymentHash,
      expect.objectContaining({ address: ADDRESS })
    )
  })

  it('pays once with the swipe of a phone, however often it is swiped', async () => {
    pendingPayment()
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(152)
    toAddress()
    const { container } = render(<SendPreviewStep />)
    const swipe = async () => {
      const thumb = container.querySelector('.lw-fill')!
      fireEvent.mouseDown(thumb, { clientX: 0 })
      fireEvent.mouseMove(window, { clientX: 100 })
      await act(async () => void fireEvent.mouseUp(window))
    }

    // Before the quote there is nothing to agree to.
    await swipe()
    expect(mocks.payQuotedInvoice).not.toHaveBeenCalled()

    await payButton()
    await swipe()
    await swipe()
    await waitFor(() => expect(mocks.payQuotedInvoice).toHaveBeenCalledOnce())
    vi.restoreAllMocks()
  })

  it('keeps the invoice memo as the destination of a paid invoice', async () => {
    const user = userEvent.setup()
    toInvoice()
    render(
      <>
        <Receipt />
        <SendPreviewStep />
      </>
    )

    await user.click(await payButton())

    await waitFor(() =>
      expect(receipt()).toMatchObject({ destination: 'Two coffees' })
    )
    // An invoice names no address to remember.
    expect(rememberPaymentDestination).not.toHaveBeenCalled()
  })

  it('pays from the wallet the server reports now, not the one cached on screen', async () => {
    const user = userEvent.setup()
    const moved = 'nostr+walletconnect://moved'
    mocks.freshMe.mockResolvedValue({
      effectiveNwcString: moved,
      nwcString: moved
    })
    toAddress()
    render(<SendPreviewStep />)

    await user.click(await payButton())

    await waitFor(() => expect(mocks.payQuotedInvoice).toHaveBeenCalled())
    expect(mocks.freshMe).toHaveBeenCalledWith('/api/users/me')
    expect(mocks.payQuotedInvoice.mock.calls[0][0]).toBe(moved)
  })

  it('locks the button while the payment is in flight so it cannot be sent twice', async () => {
    const user = userEvent.setup()
    toAddress()
    const payment = pendingPayment()
    render(<SendPreviewStep />)
    const pay = await payButton()

    await user.click(pay)
    await waitFor(() => expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1))

    expect(pay).toBeDisabled()
    expect(pay).toHaveTextContent('Paying...')
    await user.click(pay)
    await user.keyboard('{Enter}')
    await settle()
    expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1)

    payment.succeed()
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/send/summary')
    )
    expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1)
  })

  it('confirms with Enter, once, and ignores Enter with a modifier key', async () => {
    const user = userEvent.setup()
    toAddress()
    pendingPayment()
    render(<SendPreviewStep />)
    await payButton()

    await user.keyboard('{Control>}{Enter}{/Control}')
    await settle()
    expect(mocks.payQuotedInvoice).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await waitFor(() => expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1))

    await user.keyboard('{Enter}')
    await settle()
    expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1)
  })

  it('does not pay twice when Enter is pressed on the focused pay button', async () => {
    const user = userEvent.setup()
    toAddress()
    pendingPayment()
    render(<SendPreviewStep />)
    const pay = await payButton()

    pay.focus()
    await user.keyboard('{Enter}')
    await settle()

    expect(mocks.payQuotedInvoice).toHaveBeenCalledTimes(1)
  })

  it('cannot be paid without a wallet', async () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }
    toAddress()
    render(<SendPreviewStep />)

    expect(await payButton()).toBeDisabled()
  })

  it('sends nothing when the wallet was disconnected since the screen opened', async () => {
    const user = userEvent.setup()
    mocks.freshMe.mockResolvedValue({ effectiveNwcString: null, nwcString: '' })
    toAddress()
    render(<SendPreviewStep />)

    await user.click(await payButton())

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('No wallet connected')
    )
    expect(mocks.payQuotedInvoice).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalledWith('/wallet/send/summary')
  })
})

describe('SendPreviewStep · when the payment does not go through', () => {
  it('shows the wallet’s reason for a refused payment and lets the user try again', async () => {
    const user = userEvent.setup()
    toAddress()
    mocks.payQuotedInvoice.mockRejectedValueOnce(
      new Error('Insufficient balance')
    )
    render(
      <>
        <Receipt />
        <SendPreviewStep />
      </>
    )

    await user.click(await payButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Insufficient balance'
    )
    expect(mocks.toast.error).toHaveBeenCalledWith('Insufficient balance')
    expect(receipt()).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalledWith('/wallet/send/summary')
    // The wallet said no: nothing is in flight, so paying again is safe.
    expect(await payButton()).toBeEnabled()
  })

  it('falls back to a generic failure when the wallet gives no reason', async () => {
    const user = userEvent.setup()
    toAddress()
    mocks.payQuotedInvoice.mockRejectedValueOnce(new Error(''))
    render(<SendPreviewStep />)

    await user.click(await payButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('Payment failed')
  })
})
