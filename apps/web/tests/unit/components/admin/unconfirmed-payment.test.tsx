import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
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
  destinationDigest,
  dismissPayment,
  paymentMade,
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
const failed = () => ({
  type: 'outgoing',
  state: 'failed',
  payment_hash: invoice.paymentHash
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

  it('is on record with the account, the wallet and the order', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    expect(unresolvedPayments('user-pubkey')).toMatchObject([
      { walletId: 'w1', orderId: 'swap-1', id: invoice.paymentHash }
    ])
  })

  it.each(['EXPIRED', 'CANCELED'])(
    'can still be checked when the order is %s',
    async status => {
      respond('get', '/api/wallet/swaps/swap-1', swap())
      const { unmount } = render(
        <SwapTracker swapId="swap-1" onNew={vi.fn()} />
      )
      await click(/^Pay 1,000/)
      await screen.findByRole('alert')
      unmount()
      clearApiCache()

      respond('get', '/api/wallet/swaps/swap-1', swap({ status }))
      render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
      expect(
        await screen.findByRole('button', { name: 'Check payment' })
      ).toBeEnabled()
      expect(screen.queryByRole('button', { name: 'Pay again' })).toBeNull()
      await accept(NOT_PAID)
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: NOT_PAID })).toBeNull()
      )
    }
  )

  it('only has its own history once the wallet was removed', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    const [record] = unresolvedPayments('user-pubkey')
    // Another page asked: this one has to read the connection.
    window.localStorage.clear()
    act(() => saveUnresolvedPayment({ ...record, walletId: 'gone' }))
    respondError('get', '/api/remote-wallets/gone/connection-string', 404, 'x')
    await click('Check payment')
    await waitFor(() =>
      expect(toast.error).toHaveBeenLastCalledWith(
        expect.stringContaining('own history')
      )
    )
    expect(screen.getByRole('button', { name: NOT_PAID })).toBeEnabled()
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
      expect(unresolvedPayments('user-pubkey')).toMatchObject([
        { walletId: 'w1' }
      ])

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

/** Presses `name` and accepts its warning. */
const accept = async (name: string) => {
  await click(name)
  await userEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name })
  )
}
const again = () => accept('Pay again')
const NOT_PAID = 'I checked, it was not paid'

describe('paying again in the admin', () => {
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

    wallet.lookupInvoice.mockResolvedValue(failed())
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
    saveUnresolvedPayment({ ...record, expiresAt: 0, sentAt: 0 })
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

  it('is only for the payments there were when the dialog opened', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    const inDialog = async (name: string, meanwhile: () => void) => {
      await click(name)
      const dialog = within(await screen.findByRole('alertdialog'))
      act(meanwhile)
      expect(dialog.getByText(/1,000 sats/)).toBeInTheDocument()
      await userEvent.click(dialog.getByRole('button', { name }))
    }
    const [record] = unresolvedPayments('user-pubkey')
    const elsewhere = { ...record, sentAt: record.sentAt + 1, amountSats: 7 }

    await inDialog('Pay again', () =>
      saveUnresolvedPayment({
        ...elsewhere,
        id: 'other',
        orderId: 'swap-2',
        attempts: ['2']
      })
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Pay again' })).toBeEnabled()
    )
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)

    await inDialog(NOT_PAID, () =>
      saveUnresolvedPayment({
        ...elsewhere,
        attempts: [...record.attempts, '3']
      })
    )
    expect(
      unresolvedPayments('user-pubkey')
        .flatMap(p => p.attempts)
        .sort()
    ).toEqual(['2', '3'])
  })

  it('leaves an attempt sent since the dialog opened, in the wizard', async () => {
    await openWizardToSend()
    await click(NOT_PAID)
    const dialog = within(await screen.findByRole('alertdialog'))
    const [record] = unresolvedPayments('user-pubkey')
    act(() =>
      saveUnresolvedPayment({ ...record, attempts: [...record.attempts, '2'] })
    )
    await userEvent.click(dialog.getByRole('button', { name: NOT_PAID }))
    expect(unresolvedPayments('user-pubkey')).toMatchObject([
      { attempts: ['2'] }
    ])
  })

  it('does not stay on after a payment to the extension', async () => {
    vi.stubGlobal('webln', {
      enable: vi.fn(async () => undefined),
      makeInvoice: vi.fn(async () => ({ paymentRequest: invoice.bolt11 }))
    })
    const sendSome = async () => {
      await userEvent.type(await screen.findByPlaceholderText('sats'), '1000')
      await click('Send')
    }
    const offered = () =>
      screen.findByRole('button', { name: 'Pay again' }, { timeout: 4000 })
    try {
      await openPanelToSend()
      await click('Send to Alby')
      await sendSome()
      await offered()
      await again()
      await sendSome()
      await waitFor(() => expect(wallet.payInvoice).toHaveBeenCalledTimes(2))
      expect(await offered()).toBeEnabled()
    } finally {
      vi.unstubAllGlobals()
    }
  }, 20_000)

  it('does not stay on in the wallet panel', async () => {
    const attempts = () => unresolvedPayments('user-pubkey')[0].attempts.length
    await openPanelToSend(invoice.bolt11)
    await screen.findByRole('alert', {}, { timeout: 4000 })
    await again()
    // Not after a payment, which here has no outcome either…
    await click('Continue')
    await waitFor(() => expect(attempts()).toBe(2))
    expect(
      await screen.findByRole(
        'button',
        { name: 'Pay again' },
        { timeout: 4000 }
      )
    ).toBeEnabled()

    // …nor after leaving.
    await again()
    await click('Cancel')
    await click('Send')
    await userEvent.type(
      await screen.findByPlaceholderText('Lightning address or invoice'),
      invoice.bolt11
    )
    await click('Continue')
    await screen.findByRole('button', { name: 'Pay again' }, { timeout: 4000 })
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  }, 20_000)

  it('is not what a first press does in the wizard', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    cleanup()

    // Another order to the same account.
    invoice = signedInvoice()
    await openWizardToSend()
    expect(
      await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    ).toBeInTheDocument()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('is only for the destination it was accepted for', async () => {
    const [first, second] = [signedInvoice(), signedInvoice()]
    for (const { bolt11 } of [first, second]) {
      await openPanelToSend(bolt11)
      await screen.findByRole('alert', {}, { timeout: 4000 })
      cleanup()
    }
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
    expect(unresolvedPayments('user-pubkey')).toMatchObject([
      { walletId: 'w1' },
      { walletId: 'w1' }
    ])

    await openPanelToSend(first.bolt11)
    await again()
    await screen.findByRole('button', { name: 'Continue' })
    const field = screen.getByPlaceholderText('Lightning address or invoice')
    await userEvent.clear(field)
    await userEvent.type(field, second.bolt11)
    await click('Continue')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  }, 20_000)

  it('warns about the next destination before asking for the amount', async () => {
    const next = signedInvoice({ sats: null })
    await openPanelToSend(invoice.bolt11)
    await screen.findByRole('alert', {}, { timeout: 4000 })
    const [record] = unresolvedPayments('user-pubkey')
    saveUnresolvedPayment({
      ...record,
      id: next.paymentHash,
      to: destinationDigest(next.paymentHash)
    })
    await again()
    await screen.findByRole('button', { name: 'Continue' })
    const field = screen.getByPlaceholderText('Lightning address or invoice')
    await userEvent.clear(field)
    await userEvent.type(field, next.bolt11)
    await click('Continue')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  }, 15_000)

  it('takes the word of the user that it was not paid', async () => {
    await openWizardToSend()
    await accept(NOT_PAID)
    expect(await screen.findByRole('button', { name: /^Send/ })).toBeEnabled()
    expect(screen.queryByText(/safe to retry/)).toBeNull()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    cleanup()

    respond('get', '/api/wallet/swaps/swap-1', swap())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await accept(NOT_PAID)
    expect(
      await screen.findByRole('button', { name: /^Pay 1,000/ })
    ).toBeEnabled()
    cleanup()

    await openPanelToSend(invoice.bolt11)
    await screen.findByRole('alert', {}, { timeout: 4000 })
    await accept(NOT_PAID)
    expect(
      await screen.findByRole('button', { name: 'Continue' })
    ).toBeEnabled()
  }, 20_000)

  it('is offered by the wallet panel once the payment is ruled out', async () => {
    await openPanelToSend(invoice.bolt11)
    await screen.findByRole('alert', {}, { timeout: 4000 })
    wallet.lookupInvoice.mockResolvedValue(failed())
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
      await vi.advanceTimersByTimeAsync(119_000)
      expect(toast.error).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000)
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

  it('is over when the provider completed the order', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap({ status: 'COMPLETED' }))
    const onDone = vi.fn()
    await openWizardToSend(onDone)
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('swap-1'))
    expect(unresolvedPayments('user-pubkey')).toEqual([])
  })

  it('is sent again only after the warning', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    const paid = respond('post', '/api/wallet/swaps/swap-1/paid', {})
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    sendPayment.mockResolvedValue({ preimage: invoice.preimage })
    await again()
    await waitFor(() => expect(paid).toHaveLength(1))
    expect(sendPayment).toHaveBeenCalledTimes(2)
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

  it('that says the user rejected it is not safe to repeat', async () => {
    sendPayment.mockRejectedValue(new Error('User rejected'))
    respond('get', '/api/wallet/swaps/swap-1', swap())
    await openWizardToSend()
    expect(
      await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/safe to retry/)).toBeNull()
  })

  it('is over when the provider of the order got it', async () => {
    sendPayment.mockRejectedValue(new Error('User rejected'))
    respond(
      'get',
      '/api/wallet/swaps/swap-1',
      swap({ paidAt: new Date().toISOString() })
    )
    const onDone = vi.fn()
    await openWizardToSend(onDone)
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('swap-1'))
    expect(unresolvedPayments('user-pubkey')).toEqual([])
  })

  it('is never called safe to repeat, also without a record', async () => {
    sendPayment.mockImplementation(async () => {
      unresolvedPayments('user-pubkey').forEach(dismissPayment)
      throw new Error('timeout')
    })
    await openWizardToSend()
    expect(
      await screen.findByRole('heading', { name: 'Payment not confirmed.' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/safe to retry/)).toBeNull()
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

  it('lives from its arrival, whatever the clock of the device', async () => {
    const hours = (n: number) =>
      new Date(Date.now() + n * 3600_000).toISOString()
    respond(
      'post',
      '/api/wallet/swaps',
      swap({ createdAt: hours(-3), expiresAt: hours(-2) })
    )
    await openWizardToReview()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled()
    )
    expect(screen.queryByText(/order has expired/)).toBeNull()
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
    const next = await screen.findByRole(
      'button',
      { name: 'New order' },
      { timeout: 3000 }
    )
    expect(screen.getByRole('button', { name: 'Check payment' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Pay again' })).toBeNull()
    await userEvent.click(next)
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

describe('an order paid from another tab', () => {
  const elsewhere = () =>
    paymentMade({
      id: invoice.paymentHash,
      account: 'other',
      to: '',
      walletId: 'w2',
      amountSats: 1000,
      expiresAt: null,
      sentAt: Date.now(),
      attempts: [],
      rejected: [],
      failures: []
    })
  const reports = () => respond('post', '/api/wallet/swaps/swap-1/paid', {})

  it('is not called unpaid by the wizard', async () => {
    wallet.payInvoice.mockImplementation(async () => {
      elsewhere()
      throw new Nip47WalletError('Balance too low', 'INSUFFICIENT_BALANCE')
    })
    const onDone = vi.fn()
    await openWizardToSend(onDone)
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('swap-1'))
    expect(screen.queryByText(/safe to retry/)).toBeNull()
    expect(toast.success).toHaveBeenCalledWith('This invoice is already paid.')
  })

  /** The order as the server has it: it opens again with the proof. */
  function order(status = 'PENDING') {
    let state = { status, paidAt: null as string | null }
    respond('get', '/api/wallet/swaps/swap-1', () => swap(state))
    return respond('post', '/api/wallet/swaps/swap-1/paid', () => {
      state = { status: 'PENDING', paidAt: new Date().toISOString() }
      return swap(state)
    })
  }
  const PAID = 'You already paid this order.'

  it.each(['PENDING', 'EXPIRED', 'CANCELED'])(
    'still gets its proof from a wallet when it is %s, whatever the balance',
    async status => {
      // The first proof was lost: the invoice is paid, the order does not know.
      elsewhere()
      const reported = order(status)
      respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 0 })
      // Another wallet does not answer, and holds nothing back.
      respond('get', '/api/remote-wallets', [
        { id: 'w0', name: 'Gone', type: 'NWC', isDefault: true },
        { id: 'w1', name: 'Main', type: 'NWC', isDefault: false }
      ])
      respondError('get', '/api/remote-wallets/w0/connection-string', 404, 'x')
      wallet.lookupInvoice.mockResolvedValue(settled())
      render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)

      await screen.findByText(PAID)
      expect(screen.queryByRole('button', { name: /^Pay / })).toBeNull()
      await click('Check payment')

      await screen.findByRole('heading', {
        name: 'Sats sent. Pesos on the way.'
      })
      expect(screen.queryByText(PAID)).toBeNull()
      expect(toast.success).toHaveBeenCalledWith('Payment confirmed')
      expect(reported.map(r => r.body)).toEqual([
        { preimage: invoice.preimage }
      ])
      expect(wallet.payInvoice).not.toHaveBeenCalled()
    }
  )

  it('stays as it is when no wallet has the proof', async () => {
    elsewhere()
    const reported = order()
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click('Check payment')
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'None of your wallets answered with the proof'
      )
    )
    expect(
      await screen.findByRole('button', { name: 'Check payment' })
    ).toBeEnabled()
    expect(reported).toEqual([])
    expect(wallet.payInvoice).not.toHaveBeenCalled()
  })

  it('says so when the proof could not be sent, and offers to send it', async () => {
    respond('get', '/api/wallet/swaps/swap-1', swap())
    respondError('post', '/api/wallet/swaps/swap-1/paid', 503, 'Busy')
    wallet.payInvoice.mockResolvedValue({ preimage: invoice.preimage })
    wallet.lookupInvoice.mockResolvedValue(settled())
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByText(PAID)

    await click('Check payment')
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'The proof could not be sent: Busy'
      )
    )

    order()
    await click('Check payment')
    await waitFor(() => expect(screen.queryByText(PAID)).toBeNull())
    expect(wallet.payInvoice).toHaveBeenCalledOnce()
  })

  it('ends its check without a proof to report', async () => {
    const orders = respond('get', '/api/wallet/swaps/swap-1', swap())
    const reported = reports()
    render(<SwapTracker swapId="swap-1" onNew={vi.fn()} />)
    await click(/^Pay 1,000/)
    await screen.findByRole('alert')
    elsewhere()
    // The check itself reads it once, for what the provider knows.
    const before = orders.length + 1
    await click('Check payment')
    await screen.findByText(PAID)
    expect(toast.error).not.toHaveBeenCalled()
    expect(reported).toEqual([])
    // The order is read again.
    await waitFor(() => expect(orders.length).toBeGreaterThan(before))
  })

  it('is said to be paid in the wallet panel', async () => {
    elsewhere()
    await openPanelToSend(invoice.bolt11)
    await waitFor(
      () =>
        expect(toast.error).toHaveBeenCalledWith(
          'This invoice is already paid.'
        ),
      { timeout: 4000 }
    )
    expect(wallet.payInvoice).not.toHaveBeenCalled()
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
