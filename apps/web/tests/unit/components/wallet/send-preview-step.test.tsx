import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SendPreviewStep } from '@/components/wallet/send/preview-step'
import { __resetContactsCacheForTests } from '@/lib/client/contacts-store'
import {
  resetAllFlows,
  sendActions,
  useSendFlow
} from '@/lib/client/wallet-flow-store'
import type { PaymentQuote } from '@/lib/client/nwc/pay'
import { PaymentUnconfirmedError } from '@/lib/client/nwc/errors'
import {
  destinationDigest,
  saveUnresolvedPayment,
  unresolvedPayments,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'
import { signedInvoice } from '@/tests/helpers/bolt11'

const replaceMock = vi.hoisted(() => vi.fn())
const quotePaymentMock = vi.hoisted(() => vi.fn())
const payQuotedInvoiceMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: replaceMock })
}))

vi.mock('@/lib/analytics/gtag', () => ({
  trackEvent: vi.fn()
}))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: {
      effectiveNwcString: 'nostr+walletconnect://test',
      nwcString: 'nostr+walletconnect://test',
      walletId: 'w1'
    },
    loading: false,
    error: null,
    refetch: async () => undefined
  }),
  invalidateApiPath: vi.fn()
}))

const apiGet = vi.hoisted(() => vi.fn())
const lookupInvoice = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  getNwcClient: async () => ({ lookupInvoice })
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    apiClient: { get: apiGet }
  })
}))

vi.mock('@/lib/client/use-yadio-ticker', () => ({
  useYadioRates: () => ({
    rates: null,
    btcUsd: null,
    fetchedAt: null,
    loading: false,
    error: null
  }),
  convertSats: () => null
}))

vi.mock('@/lib/client/nwc', () => ({
  quotePayment: quotePaymentMock,
  payQuotedInvoice: payQuotedInvoiceMock
}))

const ADDRESS = 'satoshi@example.com'
const PAID = signedInvoice()

function quote(comment: string | null): PaymentQuote {
  return {
    paymentRequest: 'lnbc1quote',
    amountSats: 1000,
    expiresAt: null,
    feeSats: null,
    feeQuoteStatus: 'unavailable',
    feeQuoteMessage: 'Fees arrive with settlement.',
    comment
  }
}

function ResultProbe() {
  const flow = useSendFlow()
  return (
    <div data-testid="send-result" data-comment={flow.result?.comment ?? ''} />
  )
}

describe('SendPreviewStep payer note', () => {
  beforeEach(() => {
    window.localStorage.clear()
    __resetContactsCacheForTests()
    resetAllFlows()
    replaceMock.mockReset()
    apiGet.mockReset().mockResolvedValue(undefined)
    lookupInvoice.mockReset()
    quotePaymentMock.mockReset()
    payQuotedInvoiceMock.mockReset()
    payQuotedInvoiceMock.mockResolvedValue({
      preimage: 'ab',
      feesPaidSats: 2
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    )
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
    sendActions.setComment('Coffee')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('quotes with the note and shows it before paying', async () => {
    quotePaymentMock.mockResolvedValue(quote('Coffee'))
    render(<SendPreviewStep />)

    expect(await screen.findByText('Coffee')).toBeInTheDocument()
    expect(screen.getByText('Note')).toBeInTheDocument()
    await waitFor(() => {
      expect(quotePaymentMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'lnurl-pay', address: ADDRESS }),
        1000,
        'Coffee'
      )
    })
  })

  it('pays without the note when the recipient rejects it', async () => {
    const user = userEvent.setup()
    quotePaymentMock.mockResolvedValue(quote(null))
    render(
      <>
        <ResultProbe />
        <SendPreviewStep />
      </>
    )

    expect(
      await screen.findByText(
        'The recipient did not accept the note. This payment will be sent without it.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText('Coffee')).toBeNull()

    await user.click(screen.getByRole('button', { name: /Pay 1,000 sats/ }))

    await waitFor(() => {
      expect(screen.getByTestId('send-result')).toHaveAttribute(
        'data-comment',
        ''
      )
    })
    expect(payQuotedInvoiceMock).toHaveBeenCalledWith(
      'nostr+walletconnect://test',
      expect.objectContaining({ comment: null, paymentRequest: 'lnbc1quote' }),
      expect.anything()
    )
    expect(replaceMock).toHaveBeenCalledWith('/wallet/send/summary')
  })

  it('keeps the accepted note on the receipt', async () => {
    const user = userEvent.setup()
    quotePaymentMock.mockResolvedValue(quote('Coffee'))
    render(
      <>
        <ResultProbe />
        <SendPreviewStep />
      </>
    )

    await screen.findByRole('button', { name: /Pay 1,000 sats/ })
    await user.click(screen.getByRole('button', { name: /Pay 1,000 sats/ }))

    await waitFor(() => {
      expect(screen.getByTestId('send-result')).toHaveAttribute(
        'data-comment',
        'Coffee'
      )
    })
  })

  /** The payer's side: a timeout leaves the payment on record. */
  function leavesUnresolved(over: Partial<UnresolvedPayment> = {}) {
    payQuotedInvoiceMock.mockImplementationOnce(async () => {
      saveUnresolvedPayment({
        id: PAID.paymentHash,
        account: '',
        to: destinationDigest(ADDRESS),
        walletId: 'w1',
        amountSats: 1000,
        expiresAt: null,
        sentAt: Date.now(),
        attempts: ['1'],
        rejected: [],
        failures: [],
        ...over
      })
      throw new PaymentUnconfirmedError(PAID.paymentHash)
    })
  }
  const pay = async () =>
    userEvent.click(
      await screen.findByRole('button', { name: /Pay 1,000 sats/ })
    )
  const settled = { type: 'outgoing', state: 'settled', ...PAID }

  it('finds an unconfirmed payment after leaving, with another note', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    const { unmount } = render(<SendPreviewStep />)
    await pay()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A payment of 1,000 sats is not confirmed'
    )
    // The button that was pressed is gone: its place is kept.
    expect(document.activeElement).toContainElement(screen.getByRole('alert'))
    expect(document.body).not.toHaveFocus()
    unmount()

    sendActions.setComment('Another note')
    apiGet.mockResolvedValue({ connectionString: 'nostr+walletconnect://w1' })
    lookupInvoice.mockResolvedValue(settled)
    render(
      <>
        <ResultProbe />
        <SendPreviewStep />
      </>
    )
    expect(screen.queryByRole('button', { name: /Pay 1,000/ })).toBeNull()
    expect(screen.queryByText('Swipe to pay')).toBeNull()
    await userEvent.keyboard('{Enter}')
    await userEvent.click(screen.getByRole('button', { name: 'Check payment' }))

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith('/wallet/send/summary')
    )
    expect(apiGet).toHaveBeenLastCalledWith(
      '/api/remote-wallets/w1/connection-string'
    )
    expect(payQuotedInvoiceMock).toHaveBeenCalledTimes(1)
    // The note typed now is not the one of the payment that was found.
    expect(screen.getByTestId('send-result')).toHaveAttribute(
      'data-comment',
      ''
    )
  })

  it('sees a payment that another tab has just started', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    render(<SendPreviewStep />)
    await screen.findByRole('button', { name: /Pay 1,000 sats/ })

    window.localStorage.setItem(
      'lawallet-unresolved-payment::other:w1',
      JSON.stringify({
        id: 'other',
        account: '',
        to: destinationDigest(ADDRESS),
        walletId: 'w1',
        amountSats: 5,
        expiresAt: null,
        sentAt: 1,
        attempts: ['1'],
        rejected: [],
        failures: []
      })
    )
    fireEvent(window, new StorageEvent('storage'))
    expect(await screen.findByRole('alert')).toHaveTextContent('5 sats')
    expect(screen.queryByRole('button', { name: /Pay 1,000/ })).toBeNull()
  })

  it('keeps the warning when the check has no answer', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    render(<SendPreviewStep />)
    await pay()

    apiGet.mockRejectedValueOnce(new Error('Network error'))
    await userEvent.click(
      await screen.findByRole('button', { name: 'Check payment' })
    )
    expect(
      await screen.findByRole('button', { name: 'Check payment' })
    ).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Pay 1,000/ })).toBeNull()
  })

  it('offers to pay once the wallet rules the payment out', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    render(<SendPreviewStep />)
    await pay()

    apiGet.mockResolvedValue({ connectionString: 'nostr+walletconnect://w1' })
    lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'failed',
      payment_hash: PAID.paymentHash
    })
    await userEvent.click(
      await screen.findByRole('button', { name: 'Check payment' })
    )
    expect(
      await screen.findByRole('button', { name: /Pay 1,000 sats/ })
    ).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes the word of the user that it was not paid', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    render(<SendPreviewStep />)
    await pay()
    const label = { name: 'I checked, it was not paid' }
    await userEvent.click(await screen.findByRole('button', label))
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', label)
    )
    expect(
      await screen.findByRole('button', { name: /Pay 1,000 sats/ })
    ).toBeEnabled()
    expect(payQuotedInvoiceMock).toHaveBeenCalledTimes(1)
  })

  it('does not warn about a payment the user went on after', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved({ passed: true })
    render(<SendPreviewStep />)
    await pay()
    expect(
      await screen.findByRole('button', { name: /Pay 1,000 sats/ })
    ).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Check payment' })).toBeNull()
  })

  it('warns about the invoice on screen also after a later payment', async () => {
    quotePaymentMock.mockResolvedValue({
      ...quote(null),
      paymentRequest: PAID.bolt11
    })
    leavesUnresolved({ passed: true })
    render(<SendPreviewStep />)
    await pay()
    // The payment's own error is an alert too: this is the warning.
    expect(
      await screen.findByRole('button', { name: 'Check payment' })
    ).toBeInTheDocument()
  })

  it('takes the word of the user only for what the dialog showed', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    render(<SendPreviewStep />)
    await pay()
    const name = { name: 'I checked, it was not paid' }
    await userEvent.click(await screen.findByRole('button', name))
    const dialog = within(await screen.findByRole('alertdialog'))
    const [shown] = unresolvedPayments('')
    act(() => saveUnresolvedPayment({ ...shown, attempts: ['1', '2'] }))
    await userEvent.click(dialog.getByRole('button', name))
    expect(unresolvedPayments('')).toMatchObject([{ attempts: ['2'] }])
  })

  it('pays again only after the warning is accepted', async () => {
    quotePaymentMock.mockResolvedValue(quote(null))
    leavesUnresolved()
    render(<SendPreviewStep />)
    await pay()
    expect(payQuotedInvoiceMock.mock.lastCall?.[2]).toMatchObject({
      account: '',
      destination: ADDRESS,
      walletId: 'w1',
      again: undefined
    })

    const again = { name: 'Pay again' }
    await userEvent.click(await screen.findByRole('button', again))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'paid twice'
    )
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(payQuotedInvoiceMock).toHaveBeenCalledTimes(1)

    await userEvent.click(await screen.findByRole('button', again))
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', again)
    )
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith('/wallet/send/summary')
    )
    expect(payQuotedInvoiceMock.mock.lastCall?.[2]).toMatchObject({
      again: ['1']
    })
  })
})
