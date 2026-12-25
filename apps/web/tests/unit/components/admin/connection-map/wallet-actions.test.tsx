import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nip19 } from 'nostr-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signedInvoice } from '@/tests/helpers/bolt11'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
// Only what talks to the wallet; destinations are read for real.
vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  payInvoice: vi.fn(),
  payLnurl: vi.fn(),
  makeInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))

import { toast } from 'sonner'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  lookupInvoice,
  makeInvoice,
  payInvoice,
  payLnurl
} from '@/lib/client/nwc'

const NWC = 'nostr+walletconnect://test'
const INVOICE = signedInvoice({ sats: 1500 })
const webln = {
  enable: vi.fn(),
  sendPayment: vi.fn(),
  makeInvoice: vi.fn()
}
const withWebLn = () =>
  Object.defineProperty(window, 'webln', { value: webln, configurable: true })

const button = (name: string) => screen.getByRole('button', { name })
const onPaid = vi.fn()
const onReceivingChange = vi.fn()

function mount() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(
    <WalletActions
      walletId="w1"
      walletName="Savings"
      disabled={false}
      onPaid={onPaid}
      onReceivingChange={onReceivingChange}
    />
  )
  return user
}

type User = ReturnType<typeof mount>

/** Types into the field of a step, once its connection was read. */
async function fill(user: User, placeholder: string, text: string) {
  const field = await screen.findByPlaceholderText(placeholder)
  await waitFor(() => expect(field).toBeEnabled())
  await user.type(field, text)
}

/** The payment call is looked at every 2.5 s. */
const nextLook = () => act(() => vi.advanceTimersByTimeAsync(2_600))

const DESTINATION = 'Lightning address or invoice'

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.resetAllMocks()
  window.localStorage.clear()
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets/w1/connection-string', {
    connectionString: NWC
  })
  respond('get', '/api/remote-wallets/w1/balance', {
    balanceSats: 5000,
    reachable: true
  })
  vi.mocked(makeInvoice).mockResolvedValue({
    bolt11: INVOICE.bolt11,
    paymentHash: INVOICE.paymentHash,
    amountSats: 1500
  } as never)
  vi.mocked(lookupInvoice).mockResolvedValue({ settled: false } as never)
})

afterEach(() => {
  vi.useRealTimers()
  delete (window as { webln?: unknown }).webln
})

describe('when the connection of the wallet cannot be read', () => {
  beforeEach(() =>
    respondError('get', '/api/remote-wallets/w1/connection-string', 500, 'Down')
  )
  const refused = () =>
    waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet connection unavailable')
    )

  it('makes no invoice', async () => {
    const user = mount()
    await user.click(button('Receive'))
    await fill(user, 'sats', '1500')
    await user.click(button('Generate invoice'))

    await refused()
    expect(makeInvoice).not.toHaveBeenCalled()
  })

  it('pays nothing, and does not call it sent', async () => {
    const user = mount()
    await user.click(button('Send'))
    await fill(user, DESTINATION, INVOICE.bolt11)
    await user.click(button('Continue'))

    await refused()
    expect(payInvoice).not.toHaveBeenCalled()
    expect(screen.queryByText('Payment sent')).toBeNull()
  })

  it('does not ask the extension for an invoice', async () => {
    withWebLn()
    const user = mount()
    await user.click(button('Send'))
    await user.click(await screen.findByRole('button', { name: /alby/i }))
    await fill(user, 'sats', '210')
    await user.click(button('Send'))

    await refused()
    expect(webln.makeInvoice).not.toHaveBeenCalled()
  })
})

describe('receiving into a wallet from the map', () => {
  async function invoice() {
    const user = mount()
    await user.click(button('Receive'))
    await fill(user, 'sats', '1500')
    await user.click(button('Generate invoice'))
    await screen.findByText('Invoice')
    return user
  }

  it('waits for the invoice to be paid, also when a look fails, and then says so', async () => {
    vi.mocked(lookupInvoice)
      .mockRejectedValueOnce(new Error('relay closed'))
      .mockResolvedValueOnce({ settled: false } as never)
      .mockResolvedValue({ settled: true } as never)
    const user = await invoice()
    expect(makeInvoice).toHaveBeenCalledWith(NWC, 1500, 'Receive to Savings')
    expect(screen.queryByText('Payment received')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(lookupInvoice).toHaveBeenLastCalledWith(NWC, INVOICE.paymentHash)
    expect(screen.getByText('Payment received')).toBeInTheDocument()
    expect(screen.getByText('+1,500 sats')).toBeInTheDocument()
    expect(onPaid).toHaveBeenCalledOnce()

    // Paid: nothing left to look for.
    const looks = vi.mocked(lookupInvoice).mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(lookupInvoice).toHaveBeenCalledTimes(looks)

    await user.click(button('Done'))
    expect(button('Receive')).toBeEnabled()
  })

  it('copies the whole invoice, and says so when the browser refuses', async () => {
    const user = await invoice()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')

    await user.click(button('Copy invoice'))
    expect(writeText).toHaveBeenCalledWith(INVOICE.bolt11)
    expect(toast.success).toHaveBeenCalledWith('Invoice copied')

    writeText.mockRejectedValue(new Error('denied'))
    await user.click(button('Copy invoice'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed'))
  })

  it('shows the QR code only when asked', async () => {
    const user = await invoice()
    expect(button('Show QR code')).toHaveAttribute('aria-pressed', 'false')

    await user.click(button('Show QR code'))
    expect(button('Hide QR code')).toHaveAttribute('aria-pressed', 'true')
  })

  it('says why no invoice was made and keeps the amount', async () => {
    vi.mocked(makeInvoice).mockRejectedValue(new Error('Wallet is offline'))
    const user = mount()
    await user.click(button('Receive'))
    await fill(user, 'sats', '1500')
    await user.click(button('Generate invoice'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet is offline')
    )
    expect(screen.getByPlaceholderText('sats')).toHaveValue('1500')
    expect(button('Generate invoice')).toBeEnabled()
  })

  it('paid by the extension, is announced as coming until it lands', async () => {
    withWebLn()
    const user = await invoice()
    onReceivingChange.mockClear()

    await user.click(button('Pay with WebLN'))

    expect(webln.sendPayment).toHaveBeenCalledWith(INVOICE.bolt11)
    expect(
      await screen.findByText('Waiting for payment to arrive…')
    ).toBeInTheDocument()
    expect(onReceivingChange).toHaveBeenLastCalledWith(true)
    // Sent by the extension is not received by the wallet yet.
    expect(onPaid).not.toHaveBeenCalled()

    vi.mocked(lookupInvoice).mockResolvedValue({ settled: true } as never)
    await act(() => vi.advanceTimersByTimeAsync(2_500))
    expect(screen.getByText('Payment received')).toBeInTheDocument()
    expect(onReceivingChange).toHaveBeenLastCalledWith(false)
  })

  it('keeps the invoice on screen when the extension does not pay it', async () => {
    withWebLn()
    webln.sendPayment.mockRejectedValue(new Error('User rejected'))
    const user = await invoice()
    onReceivingChange.mockClear()

    await user.click(button('Pay with WebLN'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('User rejected')
    )
    expect(button('Pay with WebLN')).toBeEnabled()
    expect(onReceivingChange).not.toHaveBeenCalled()
  })
})

describe('sending from a wallet on the map', () => {
  const sending = async (to: string) => {
    const user = mount()
    await user.click(button('Send'))
    await fill(user, DESTINATION, to)
    await user.click(button('Continue'))
    return user
  }

  it('pays an address the amount typed and shows what left', async () => {
    vi.mocked(payLnurl).mockResolvedValue({} as never)
    const user = await sending('alice@example.com')
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()

    await fill(user, 'sats', '210')
    await user.click(button('Send'))

    await waitFor(() => expect(payLnurl).toHaveBeenCalled())
    await nextLook()
    expect(screen.getByText('Payment sent')).toBeInTheDocument()
    expect(screen.getByText('−210 sats')).toBeInTheDocument()
    expect(payLnurl).toHaveBeenCalledExactlyOnceWith(
      NWC,
      expect.objectContaining({ address: 'alice@example.com' }),
      210,
      undefined,
      expect.objectContaining({ walletId: 'w1', again: [] })
    )
    expect(onPaid).toHaveBeenCalledOnce()

    await user.click(button('Done'))
    await user.click(button('Send'))
    expect(await screen.findByPlaceholderText(DESTINATION)).toHaveValue('')
  })

  it('pays an invoice for its own amount without asking for one', async () => {
    vi.mocked(payInvoice).mockResolvedValue({} as never)
    await sending(INVOICE.bolt11)

    await waitFor(() => expect(payInvoice).toHaveBeenCalled())
    await nextLook()
    expect(screen.getByText('−1,500 sats')).toBeInTheDocument()
    expect(payInvoice).toHaveBeenCalledExactlyOnceWith(
      NWC,
      INVOICE.bolt11,
      undefined,
      expect.objectContaining({ walletId: 'w1' })
    )
  })

  it('looks at the balance once more before it says that a payment failed', async () => {
    // The answer was lost, and the sats leave a moment after the first look.
    vi.mocked(payInvoice).mockRejectedValue(new Error('relay closed'))
    let looks = 0
    respond('get', '/api/remote-wallets/w1/balance', () => {
      if (vi.mocked(payInvoice).mock.calls.length > 0) looks += 1
      return { balanceSats: looks > 1 ? 3500 : 5000, reachable: true }
    })
    await sending(INVOICE.bolt11)

    expect(await screen.findByText('Payment sent')).toBeInTheDocument()
    expect(looks).toBe(2)
    expect(payInvoice).toHaveBeenCalledOnce()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('asks how much for an invoice without an amount', async () => {
    vi.mocked(payInvoice).mockResolvedValue({} as never)
    const { bolt11 } = signedInvoice({ sats: null })
    const user = await sending(bolt11)

    await fill(user, 'sats', '50')
    await user.click(button('Send'))

    await waitFor(() => expect(payInvoice).toHaveBeenCalled())
    await nextLook()
    expect(screen.getByText('−50 sats')).toBeInTheDocument()
    expect(vi.mocked(payInvoice).mock.calls[0].slice(0, 3)).toEqual([
      NWC,
      bolt11,
      50
    ])
  })

  it('cannot be sent twice, or left, while the payment is under way', async () => {
    vi.mocked(payLnurl).mockReturnValue(new Promise(() => {}))
    const user = await sending('alice@example.com')
    await fill(user, 'sats', '210')
    await user.click(button('Send'))

    await waitFor(() => expect(payLnurl).toHaveBeenCalledOnce())
    expect(button('Send')).toBeDisabled()
    expect(button('Cancel')).toBeDisabled()
    expect(screen.getByPlaceholderText('sats')).toBeDisabled()
  })

  it.each([
    ['a destination that is none', 'not a destination', /./],
    ['a Nostr key', nip19.npubEncode('a'.repeat(64)), /npub is not supported/]
  ])('refuses %s and stays on the same step', async (_, to, reason) => {
    await sending(to)

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(reason))
    )
    expect(screen.getByPlaceholderText(DESTINATION)).toHaveValue(to)
    expect(payInvoice).not.toHaveBeenCalled()
    expect(payLnurl).not.toHaveBeenCalled()
  })

  describe('to the wallet of the extension', () => {
    async function toAlby(user: User) {
      await user.click(button('Send'))
      await waitFor(() => expect(button('Send to Alby')).toBeEnabled())
      await user.click(button('Send to Alby'))
      await fill(user, 'sats', '1500')
      await user.click(button('Send'))
    }

    it('pays the invoice that the extension makes for that amount', async () => {
      withWebLn()
      webln.makeInvoice.mockResolvedValue({ paymentRequest: INVOICE.bolt11 })
      vi.mocked(payInvoice).mockResolvedValue({} as never)
      await toAlby(mount())

      await waitFor(() => expect(payInvoice).toHaveBeenCalled())
      await nextLook()
      expect(screen.getByText('−1,500 sats')).toBeInTheDocument()
      expect(webln.makeInvoice).toHaveBeenCalledWith({
        amount: 1500,
        defaultMemo: 'From Savings'
      })
      expect(payInvoice).toHaveBeenCalledExactlyOnceWith(
        NWC,
        INVOICE.bolt11,
        undefined,
        expect.objectContaining({ walletId: 'w1' })
      )
      expect(onPaid).toHaveBeenCalledOnce()
    })

    it('pays nothing when the extension makes no invoice', async () => {
      withWebLn()
      webln.makeInvoice.mockRejectedValue(new Error('User rejected'))
      await toAlby(mount())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('User rejected')
      )
      expect(payInvoice).not.toHaveBeenCalled()
      expect(button('Send')).toBeEnabled()
    })

    it('says why the wallet did not pay it', async () => {
      withWebLn()
      webln.makeInvoice.mockResolvedValue({ paymentRequest: INVOICE.bolt11 })
      vi.mocked(payInvoice).mockRejectedValue(new Error('No route'))
      await toAlby(mount())

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No route'))
      expect(screen.queryByText('Payment sent')).toBeNull()
      expect(onPaid).not.toHaveBeenCalled()
    })
  })
})
