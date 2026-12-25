import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Nip47ReplyTimeoutError, Nip47WalletError } from '@getalby/sdk'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'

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
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: {} })
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { toast } from 'sonner'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { SwapTracker } from '@/components/admin/swaps/swap-tracker'
import { SwapWizard } from '@/components/admin/swaps/swap-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const NWC = 'nostr+walletconnect://payer'
const CBU = '0'.repeat(22)
let invoice: ReturnType<typeof signedInvoice>

const swap = () => ({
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
  updatedAt: new Date().toISOString()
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

async function openWizardToSend(onDone = vi.fn()) {
  respond('get', '/api/wallet/swaps/quote', [
    { provider: 'wapu', sats: 1000, arsPerBtc: 1e9, minArs: null }
  ])
  respond('post', '/api/wallet/swaps', swap())
  respond('post', '/api/wallet/swaps/swap-1/paid', {})
  render(<SwapWizard onDone={onDone} />)

  const account = screen.getByLabelText('Alias, CBU or CVU')
  await userEvent.type(account, CBU)
  await userEvent.type(screen.getByLabelText('Account holder'), 'Ana')
  await click('Continue')
  await userEvent.type(screen.getByLabelText('Amount in ARS'), '10000')
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Review' })).toBeEnabled()
  )
  await click('Review')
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
    expect(await screen.findByText(/may still go through/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pay/ })).toBeNull()
    expect(screen.getByRole('combobox')).toBeDisabled()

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
