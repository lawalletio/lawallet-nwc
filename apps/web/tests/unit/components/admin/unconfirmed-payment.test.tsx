import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Nip47ReplyTimeoutError, Nip47WalletError } from '@getalby/sdk'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { server } from '@/tests/mocks/server'

// The payers of the admin, against a wallet that does not answer pay_invoice.
const wallet = vi.hoisted(() => ({
  payInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  getNwcClient: async () => wallet
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
const settings = vi.hoisted(() => ({ data: {} as Record<string, string> }))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => settings
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { toast } from 'sonner'
import {
  saveUnresolvedPayment,
  unresolvedPayments
} from '@/lib/client/nwc/unresolved-payments'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { SwapTracker } from '@/components/admin/swaps/swap-tracker'
import { SwapWizard } from '@/components/admin/swaps/swap-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { swapRecipients } from '@/lib/client/swap-recipients-store'

const NWC = 'nostr+walletconnect://payer'
const CBU = '0'.repeat(22)
let invoice: ReturnType<typeof signedInvoice>

const swap = (over = {}) => ({
  id: 'swap-1',
  provider: 'wapu',
  externalId: 'dep-1',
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
  status: 'PENDING',
  providerStatus: null,
  receiptUrl: null,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  paidAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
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
  settings.data = {}
  window.localStorage.clear()
  clearApiCache()
  resetHarness()
  invoice = signedInvoice()
  wallet.payInvoice.mockRejectedValue(
    new Nip47ReplyTimeoutError('reply timeout: event x', 'INTERNAL')
  )
  wallet.lookupInvoice.mockResolvedValue({ type: 'outgoing', state: 'pending' })
  respond('get', '/api/remote-wallets', [
    { id: 'w1', name: 'Main', type: 'NWC', status: 'ACTIVE', isDefault: true }
  ])
  respond('get', '/api/remote-wallets/w1/connection-string', {
    connectionString: NWC
  })
  // The unconfirmed payment left the balance too low to pay a second time.
  respond('get', '/api/remote-wallets/w1/balance', seen => ({
    reachable: true,
    balanceSats: seen.length > 1 ? 0 : 5000
  }))
})

const quote = () =>
  respond('get', '/api/wallet/swaps/quote', [
    { provider: 'wapu', sats: 1000, arsPerBtc: 1e9, minArs: null }
  ])
const typeAmount = async () => {
  await userEvent.type(screen.getByLabelText('Amount in ARS'), '10000')
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Review' })).toBeEnabled()
  )
}

async function openWizardToReview(onDone = vi.fn()) {
  quote()
  respond('post', '/api/wallet/swaps/swap-1/paid', {})
  render(<SwapWizard onDone={onDone} />)

  const account = screen.getByLabelText('Alias, CBU or CVU')
  await userEvent.type(account, CBU)
  await userEvent.type(screen.getByLabelText('Account holder'), 'Ana')
  await click('Continue')
  await typeAmount()
  await click('Review')
}

async function openWizardToSend(onDone = vi.fn()) {
  respond('post', '/api/wallet/swaps', swap())
  await openWizardToReview(onDone)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
  )
  await click(/^Send/)
}

async function openPanelToSend(destination?: string) {
  respond('get', '/api/remote-wallets/w1/balance', {
    reachable: true,
    balanceSats: 5000
  })
  render(<WalletActions walletId="w1" walletName="Main" disabled={false} />)
  await click('Send')
  if (!destination) return
  await userEvent.type(
    await screen.findByPlaceholderText('Lightning address or invoice'),
    destination
  )
  await click('Continue')
}

describe('an unconfirmed payment in the admin', () => {
  it('is looked up from the swap tracker', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    const paid = respond('post', '/api/wallet/swaps/swap-1/paid', {})
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)

    await click(/^Pay 1,000/)
    expect(
      await screen.findByText('A payment of 1,000 sats is not confirmed')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pay 1,000/ })).toBeNull()

    wallet.lookupInvoice.mockResolvedValue(settled())
    await click('Check payment')

    await waitFor(() =>
      expect(paid.map(r => r.body)).toEqual([{ preimage: invoice.preimage }])
    )
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('is looked up from the swap wizard', async () => {
    const onDone = vi.fn()
    await openWizardToSend(onDone)

    expect(
      await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/safe to retry/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()

    wallet.lookupInvoice.mockResolvedValue(settled())
    await click('Check payment')

    await waitFor(() => expect(onDone).toHaveBeenCalledWith('swap-1'))
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('is looked up from the wallet panel', async () => {
    const lnurlp = 'https://example.com/.well-known/lnurlp/satoshi'
    const callbacks = vi.fn()
    vi.stubGlobal(
      'fetch',
      new Proxy(fetch, {
        apply(target, self, args: [RequestInfo | URL, RequestInit?]) {
          const url = String(args[0])
          if (url.startsWith(lnurlp)) {
            return Promise.resolve(
              Response.json({
                tag: 'payRequest',
                callback: 'https://example.com/cb',
                minSendable: 1000,
                maxSendable: 1e9,
                metadata: '[]'
              })
            )
          }
          if (url.startsWith('https://example.com/cb')) {
            callbacks()
            return Promise.resolve(Response.json({ pr: invoice.bolt11 }))
          }
          return Reflect.apply(target, self, args)
        }
      })
    )
    try {
      await openPanelToSend('satoshi@example.com')
      await userEvent.type(await screen.findByPlaceholderText('sats'), '1000')
      await click('Send')

      expect(
        await screen.findByRole('alert', {}, { timeout: 4000 })
      ).toHaveTextContent('may still go through')
      expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()

      wallet.lookupInvoice.mockResolvedValue(settled())
      await click('Check payment')

      expect(
        await screen.findByText('Payment sent', {}, { timeout: 4000 })
      ).toBeInTheDocument()
      // One invoice and one payment: the check asked for neither.
      expect(callbacks).toHaveBeenCalledTimes(1)
      expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  }, 15_000)
  it('is looked up in the wallet panel for an invoice made by WebLN', async () => {
    const webln = {
      enable: vi.fn(async () => undefined),
      makeInvoice: vi.fn(async () => ({ paymentRequest: invoice.bolt11 }))
    }
    vi.stubGlobal('webln', webln)
    try {
      await openPanelToSend()
      await click('Send to Alby')
      await userEvent.type(await screen.findByPlaceholderText('sats'), '1000')
      await click('Send')
      expect(
        await screen.findByRole('alert', {}, { timeout: 4000 })
      ).toHaveTextContent('may still go through')

      wallet.lookupInvoice.mockResolvedValue(settled())
      await click('Check payment')

      expect(
        await screen.findByText('Payment sent', {}, { timeout: 4000 })
      ).toBeInTheDocument()
      expect(webln.makeInvoice).toHaveBeenCalledTimes(1)
      expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  }, 15_000)
})

describe('paying again in the admin', () => {
  const again = async () => {
    await click('Pay again')
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Pay again'
      })
    )
  }
  beforeEach(() =>
    respond('get', '/api/remote-wallets/w1/balance', {
      reachable: true,
      balanceSats: 5000
    })
  )

  it('is offered by the tracker once the payment is ruled out', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await click('Check payment')
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())

    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'failed'
    })
    await click('Check payment')
    expect(
      await screen.findByRole('button', { name: /^Pay 1,000/ })
    ).toBeEnabled()
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining('did not go through')
    )
  })

  it('takes a warning in the tracker', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    const paid = respond('post', '/api/wallet/swaps/swap-1/paid', {})
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)

    wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
    await again()
    await waitFor(() => expect(paid).toHaveLength(1))
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  })

  it('takes a warning or a ruled out payment in the wizard', async () => {
    const onDone = vi.fn()
    await openWizardToSend(onDone)
    await click('Check payment')
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    await again()
    await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)

    // Two attempts are on record: only the end of the invoice rules both out.
    const [record] = unresolvedPayments('user-pubkey')
    saveUnresolvedPayment({ ...record, expiresAt: 0 })
    wallet.lookupInvoice.mockRejectedValue(
      new Nip47WalletError('not found', 'NOT_FOUND')
    )
    await click('Check payment')
    expect(
      await screen.findByRole('heading', { name: 'Payment failed.' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(onDone).not.toHaveBeenCalled()
  })

  it('takes a warning in the wallet panel, also after closing it', async () => {
    invoice = signedInvoice({ sats: null })
    const paySome = async () => {
      await userEvent.type(await screen.findByPlaceholderText('sats'), '700')
      await click('Send')
    }
    await openPanelToSend(invoice.bolt11)
    await paySome()
    await screen.findByRole('alert', {}, { timeout: 4000 })
    await click('Check payment')
    await waitFor(() =>
      expect(toast.error).toHaveBeenLastCalledWith(
        expect.stringContaining('own history')
      )
    )
    cleanup()

    await openPanelToSend(invoice.bolt11)
    expect(await screen.findByRole('alert')).toHaveTextContent('700 sats')
    wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
    await again()
    await paySome()
    expect(
      await screen.findByText('Payment sent', {}, { timeout: 4000 })
    ).toBeInTheDocument()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  }, 15_000)

  it('is offered by the wallet panel once the payment is ruled out', async () => {
    await openPanelToSend(invoice.bolt11)
    await screen.findByRole('alert', {}, { timeout: 4000 })
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'failed'
    })
    await click('Check payment')
    expect(
      await screen.findByRole('button', { name: 'Continue' })
    ).toBeEnabled()
  }, 15_000)

  it('stops waiting for an extension that does not answer', async () => {
    vi.stubGlobal('webln', {
      enable: () => new Promise(() => undefined),
      makeInvoice: vi.fn()
    })
    await openPanelToSend()
    await click('Send to Alby')
    await userEvent.type(await screen.findByPlaceholderText('sats'), '1000')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await vi.advanceTimersByTimeAsync(120_000)
      expect(toast.error).toHaveBeenCalledWith(
        'Your browser extension did not answer'
      )
      expect(wallet.payInvoice).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

describe('a payment by the browser extension', () => {
  const sendPayment = vi.fn()
  beforeEach(() => {
    respond('get', '/api/remote-wallets', [])
    vi.stubGlobal('webln', {
      enable: vi.fn(async () => undefined),
      sendPayment
    })
    sendPayment.mockRejectedValue(new Error('timeout'))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('without an answer is unconfirmed in the wizard', async () => {
    const onDone = vi.fn()
    await openWizardToSend(onDone)
    expect(
      await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/safe to retry/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()

    // Only the provider can tell.
    respond('get', '/api/wallet/swaps/swap-1', swap())
    await click('Check payment')
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    respond(
      'get',
      '/api/wallet/swaps/swap-1',
      swap({ paidAt: new Date().toISOString() })
    )
    await click('Check payment')
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('swap-1'))
    expect(sendPayment).toHaveBeenCalledOnce()
  })

  it('without an answer is unconfirmed in the tracker', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'may still go through'
    )
    expect(screen.queryByRole('button', { name: /^Pay 1,000/ })).toBeNull()
  })

  it('that the user rejected can be tried again', async () => {
    sendPayment.mockRejectedValue(new Error('User rejected'))
    await openWizardToSend()
    expect(
      await screen.findByRole('heading', { name: 'Payment failed.' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })
})

describe('the order of the swap wizard', () => {
  const past = () => new Date(Date.now() - 1000).toISOString()

  it('is not paid once expired: a new one is asked for', async () => {
    const orders = respond('post', '/api/wallet/swaps', seen =>
      seen.length > 1
        ? swap({ id: 'swap-2' })
        : swap({ expiresAt: new Date(Date.now() + 700).toISOString() })
    )
    await openWizardToReview()
    expect(await screen.findByText(/order has expired/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Send/ })).toBeDisabled()
    expect(orders).toHaveLength(1)

    await click('New order')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
    )
    expect(orders).toHaveLength(2)
  })

  it('is replaced on coming back to it expired', async () => {
    const orders = respond('post', '/api/wallet/swaps', seen =>
      seen.length > 1 ? swap({ id: 'swap-2' }) : swap({ expiresAt: past() })
    )
    await openWizardToReview()
    await screen.findByText(/order has expired/)
    await click('Back')
    await click('Review')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
    )
    expect(orders).toHaveLength(2)
  })

  it('that expired with an unconfirmed payment gives way to a new one', async () => {
    const orders = respond('post', '/api/wallet/swaps', () =>
      swap({ expiresAt: new Date(Date.now() + 1500).toISOString() })
    )
    await openWizardToReview()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
    )
    await click(/^Send/)
    await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    await userEvent.click(
      await screen.findByRole(
        'button',
        { name: 'New order' },
        { timeout: 3000 }
      )
    )
    await waitFor(() => expect(orders).toHaveLength(2))
    expect(screen.queryByRole('button', { name: 'Pay again' })).toBeNull()
  })

  it('is asked for once, also when leaving before it arrives', async () => {
    let arrive!: () => void
    const gate = new Promise<void>(resolve => (arrive = resolve))
    const seen: unknown[] = []
    server.use(
      http.post('*/api/wallet/swaps', async ({ request }) => {
        const body = (await request.json()) as { amountArs: number }
        seen.push(body.amountArs)
        await gate
        return HttpResponse.json(swap({ amountArs: body.amountArs }))
      })
    )
    await openWizardToReview()
    await waitFor(() => expect(seen).toHaveLength(1))
    await click('Back')
    await click('Review')
    await click('Back')
    await click('20.000')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Review' })).toBeEnabled()
    )
    await click('Review')
    expect(seen).toEqual([10_000])

    // The one for the new amount waits for that answer.
    arrive()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
    )
    expect(seen).toEqual([10_000, 20_000])
  })

  it('names the saved holder, and says when it could not be checked', async () => {
    settings.data = { integration_alias: 'true' }
    respondError('get', '/api/wallet/alias/ana.banco', 502, 'Lookup is down')
    const orders = respond('post', '/api/wallet/swaps', swap())
    quote()
    swapRecipients.remember({
      cvu: CBU,
      alias: 'ana.banco',
      bank: 'Banco',
      icon: null,
      owners: [{ type: 'F', cuit: '20123456783', name: 'Ana Gomez' }]
    })
    try {
      render(<SwapWizard onDone={vi.fn()} />)
      await userEvent.click(screen.getByLabelText('Alias, CBU or CVU'))
      await userEvent.click(await screen.findByRole('option'))

      expect(
        await screen.findByText(/could not check who holds this account/)
      ).toHaveTextContent('Lookup is down')
      expect(screen.getByText('Ana Gomez')).toBeInTheDocument()
      await typeAmount()
      await click('Review')
      await waitFor(() => expect(orders).toHaveLength(1))
      expect(orders[0].body).toMatchObject({
        destination: CBU,
        holderName: 'Ana Gomez'
      })
      expect(
        screen.getByText(/could not check who holds this account/)
      ).toBeInTheDocument()
    } finally {
      swapRecipients.forget(CBU)
    }
  })
})

describe('a refused payment in the admin', () => {
  beforeEach(() => {
    wallet.payInvoice.mockRejectedValue(
      new Nip47WalletError('Balance too low', 'INSUFFICIENT_BALANCE')
    )
  })

  it('can be tried again in the swap wizard', async () => {
    await openWizardToSend()

    expect(
      await screen.findByRole('heading', { name: 'Payment failed.' })
    ).toBeInTheDocument()
    await click('Try again')
    expect(
      await screen.findByRole('button', { name: /^Send/ })
    ).toBeInTheDocument()
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
  })

  it.each([
    ['with its amount', 1000],
    ['without an amount', null]
  ])(
    'can be tried again in the wallet panel for an invoice %s',
    async (_, sats) => {
      invoice = signedInvoice({ sats })
      await openPanelToSend(invoice.bolt11)
      const again = sats ? 'Continue' : 'Send'
      if (!sats) {
        await userEvent.type(await screen.findByPlaceholderText('sats'), '700')
        await click('Send')
      }

      await waitFor(
        () => expect(toast.error).toHaveBeenCalledWith('Balance too low'),
        { timeout: 4000 }
      )
      expect(wallet.payInvoice).toHaveBeenCalledExactlyOnceWith({
        invoice: invoice.bolt11,
        amount: sats ? undefined : 700_000
      })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(await screen.findByRole('button', { name: again })).toBeEnabled()
    },
    15_000
  )
})
