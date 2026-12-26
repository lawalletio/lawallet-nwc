import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

// Same boundaries as withdraw-screen.test.tsx, with a wallet that can change.
const mocks = vi.hoisted(() => ({
  router: { replace: vi.fn(), back: vi.fn(), push: vi.fn(), prefetch: vi.fn() },
  me: null as { effectiveNwcString: string | null; nwcString: string } | null,
  freshMe: vi.fn(),
  makeInvoice: vi.fn(),
  lookupInvoice: vi.fn(),
  submitLnurlWithdraw: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('next/navigation', () => ({ useRouter: () => mocks.router }))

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

vi.mock('@/lib/client/nwc', () => ({
  makeInvoice: mocks.makeInvoice,
  lookupInvoice: mocks.lookupInvoice
}))

vi.mock('@/lib/client/lnurl-scan', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/lnurl-scan')>()),
  submitLnurlWithdraw: mocks.submitLnurlWithdraw
}))

vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('sonner', () => ({ toast: mocks.toast }))

import {
  WithdrawHeader,
  WithdrawScreen
} from '@/components/wallet/withdraw/withdraw-screen'
import { LnurlError, type LnurlWithdrawParams } from '@/lib/client/lnurl-scan'
import { resetAllFlows, withdrawActions } from '@/lib/client/wallet-flow-store'

const NWC = 'nostr+walletconnect://test'
const WALLET = { effectiveNwcString: NWC, nwcString: NWC }

const VOUCHER: LnurlWithdrawParams = {
  callback: 'https://voucher.example/lnurl-withdraw',
  k1: 'k1-secret',
  defaultDescription: 'Meetup prize',
  minWithdrawableSats: 1000,
  maxWithdrawableSats: 1000,
  host: 'voucher.example'
}

function open(voucher: Partial<LnurlWithdrawParams> = {}) {
  withdrawActions.setParams({ ...VOUCHER, ...voucher })
  return render(<WithdrawScreen />)
}

function withdrawButton() {
  return screen.getByRole('button', { name: /^Withdraw/ })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetAllFlows()
  mocks.me = WALLET
  mocks.freshMe.mockResolvedValue(WALLET)
  mocks.makeInvoice.mockResolvedValue({
    bolt11: 'lnbc1claim',
    paymentHash: 'hash-1'
  })
  mocks.lookupInvoice.mockResolvedValue({ settled: true })
  mocks.submitLnurlWithdraw.mockResolvedValue(undefined)
  // The celebration shows its result at once and needs no chest artwork.
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  } as never)
  server.use(
    http.get(
      '*/animations/treasure-chest.lottie',
      () => new HttpResponse(null, { status: 404 })
    )
  )
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
  // Leaving the screen resets the flow one tick later.
  cleanup()
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  resetAllFlows()
})

describe('WithdrawScreen · what is offered', () => {
  it('shows who the voucher is from and its fixed amount', () => {
    open()

    expect(screen.getByText('voucher.example')).toBeInTheDocument()
    expect(screen.getByText('Meetup prize')).toBeInTheDocument()
    expect(screen.getByText('Fixed voucher amount')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Amount keypad' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Withdraw 1,000 sats' })
    ).toBeEnabled()
  })

  it('names a voucher without a host generically', () => {
    open({ host: '', defaultDescription: '' })

    expect(screen.getByText('Lightning voucher')).toBeInTheDocument()
  })

  it('sends a user without a wallet to connect one instead of offering the claim', () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }
    open()

    expect(
      screen.getByRole('heading', { name: 'No wallet connected' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Manage wallets' })
    ).toHaveAttribute('href', '/wallet/settings/remote-wallets')
    expect(screen.queryByRole('button', { name: /Withdraw/ })).toBeNull()
  })

  it('titles the page', () => {
    render(<WithdrawHeader />)

    expect(screen.getByText('Withdraw')).toBeInTheDocument()
  })
})

describe('WithdrawScreen · a voucher with a range', () => {
  const RANGE = { minWithdrawableSats: 1000, maxWithdrawableSats: 5000 }

  it('starts at the most the voucher gives and only accepts amounts inside its range', async () => {
    const user = userEvent.setup()
    open(RANGE)

    expect(screen.getByText('1,000–5,000 sats')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Withdraw 5,000 sats' })
    ).toBeEnabled()

    // 50,000 is over the maximum.
    await user.click(screen.getByRole('button', { name: 'Enter 0' }))
    expect(
      screen.getByRole('button', { name: 'Withdraw 50,000 sats' })
    ).toBeDisabled()

    // 500 is under the minimum.
    await user.click(screen.getByRole('button', { name: 'Delete last digit' }))
    await user.click(screen.getByRole('button', { name: 'Delete last digit' }))
    expect(
      screen.getByRole('button', { name: 'Withdraw 500 sats' })
    ).toBeDisabled()

    await user.click(withdrawButton())
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
  })

  it('asks for an amount once the field is emptied', async () => {
    const user = userEvent.setup()
    open(RANGE)

    for (let i = 0; i < 4; i++) {
      await user.click(
        screen.getByRole('button', { name: 'Delete last digit' })
      )
    }

    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeDisabled()
  })

  it('claims exactly the amount the user chose', async () => {
    const user = userEvent.setup()
    open(RANGE)
    for (let i = 0; i < 4; i++) {
      await user.click(
        screen.getByRole('button', { name: 'Delete last digit' })
      )
    }
    for (const digit of ['2', '5', '0', '0']) {
      await user.click(screen.getByRole('button', { name: `Enter ${digit}` }))
    }

    await user.click(
      screen.getByRole('button', { name: 'Withdraw 2,500 sats' })
    )

    expect(
      await screen.findByRole('heading', { name: 'You won.' })
    ).toBeInTheDocument()
    expect(mocks.makeInvoice).toHaveBeenCalledWith(NWC, 2500, 'Meetup prize')
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledWith(
      'https://voucher.example/lnurl-withdraw',
      'k1-secret',
      'lnbc1claim'
    )
    expect(
      screen.getByText('2,500 sats landed in your wallet.')
    ).toBeInTheDocument()
  })
})

describe('WithdrawScreen · claiming', () => {
  it('celebrates a settled claim and returns to the wallet on collect', async () => {
    const user = userEvent.setup()
    open()

    await user.click(withdrawButton())

    expect(
      await screen.findByRole('heading', { name: 'You won.' })
    ).toBeInTheDocument()
    expect(mocks.lookupInvoice).toHaveBeenCalledWith(NWC, 'hash-1')
    expect(mocks.toast.error).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Collect' }))

    expect(mocks.router.replace).toHaveBeenCalledWith('/wallet')
  })

  it('mints the invoice on the wallet the server reports now, not the one cached on screen', async () => {
    const user = userEvent.setup()
    const moved = 'nostr+walletconnect://moved'
    mocks.freshMe.mockResolvedValue({
      effectiveNwcString: moved,
      nwcString: moved
    })
    open({ defaultDescription: '' })

    await user.click(withdrawButton())

    await screen.findByRole('heading', { name: 'You won.' })
    expect(mocks.freshMe).toHaveBeenCalledWith('/api/users/me')
    expect(mocks.makeInvoice).toHaveBeenCalledWith(
      moved,
      1000,
      'LNURL withdraw'
    )
  })

  it('refuses to claim into nothing when the wallet was disconnected meanwhile', async () => {
    const user = userEvent.setup()
    mocks.freshMe.mockResolvedValue({ effectiveNwcString: null, nwcString: '' })
    open()

    await user.click(withdrawButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No wallet connected'
    )
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
    expect(mocks.submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it('shows the voucher service’s refusal in its own words and lets the user try again', async () => {
    const user = userEvent.setup()
    mocks.submitLnurlWithdraw.mockRejectedValueOnce(
      new LnurlError('This voucher was already used')
    )
    open()

    await user.click(withdrawButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This voucher was already used'
    )
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'This voucher was already used'
    )
    expect(mocks.lookupInvoice).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()

    // The refusal is final for that attempt, so a new one is allowed.
    await user.click(withdrawButton())

    await screen.findByRole('heading', { name: 'You won.' })
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledTimes(2)
  })

  it('watches the invoice it handed in when the answer is lost', async () => {
    mocks.submitLnurlWithdraw.mockRejectedValueOnce(
      new LnurlError(
        'Could not reach the withdraw service',
        'withdrawUnreachable'
      )
    )
    open()

    await userEvent.click(withdrawButton())
    await waitFor(() => expect(mocks.submitLnurlWithdraw).toHaveBeenCalled())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })

    expect(mocks.lookupInvoice).toHaveBeenCalledWith(NWC, 'hash-1')
  })

  it('does not read a voucher service failure as a wallet relay problem', async () => {
    const user = userEvent.setup()
    // The word "timeout" in a service answer must not become wallet copy.
    mocks.submitLnurlWithdraw.mockRejectedValueOnce(
      new LnurlError('gateway timeout', 'withdrawStatus', 404)
    )
    open()

    await user.click(withdrawButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Withdraw service returned 404'
    )
    expect(screen.queryByText(/Your wallet didn't respond in time/)).toBeNull()
  })

  it.each([
    ['reply timeout', "Your wallet didn't respond in time. Please try again."],
    [
      'failed to publish to relay',
      "Couldn't reach your wallet. Its relay looks offline — check the wallet connection and try again."
    ],
    ['Wallet is locked', 'Wallet is locked']
  ])(
    'explains a wallet that could not make the invoice (%s) before anything was claimed',
    async (reason, message) => {
      const user = userEvent.setup()
      mocks.makeInvoice.mockRejectedValueOnce(new Error(reason))
      open()

      await user.click(withdrawButton())

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      // No invoice, so the voucher was never spent.
      expect(mocks.submitLnurlWithdraw).not.toHaveBeenCalled()
      expect(withdrawButton()).toBeEnabled()
    }
  )

  it('clears the error once the user changes the amount', async () => {
    const user = userEvent.setup()
    mocks.makeInvoice.mockRejectedValueOnce(new Error('Wallet is locked'))
    open({ minWithdrawableSats: 100, maxWithdrawableSats: 1000 })
    await user.click(withdrawButton())
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Delete last digit' }))

    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('WithdrawScreen · waiting for the sats', () => {
  function useClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  }

  async function pass(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it('hands the voucher in once when the button is pressed twice at once', async () => {
    open()
    const button = withdrawButton()

    act(() => {
      button.click()
      button.click()
    })

    await waitFor(() => expect(mocks.submitLnurlWithdraw).toHaveBeenCalled())
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledTimes(1)
  })

  it('says the claim is being made, and offers nothing to press twice, while it is in flight', async () => {
    useClock()
    mocks.lookupInvoice.mockResolvedValue({ settled: false })
    open()

    fireEvent.click(withdrawButton())
    await pass(3_000)

    expect(
      screen.getByRole('heading', { name: 'Opening the treasure' })
    ).toBeInTheDocument()
    expect(screen.getByText('Listening for the payment')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Withdraw/ })).toBeNull()
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.router.back).toHaveBeenCalledTimes(1)
  })

  it('keeps watching through wallet hiccups and celebrates when the sats land', async () => {
    useClock()
    mocks.lookupInvoice
      .mockRejectedValueOnce(new Error('relay timeout'))
      .mockResolvedValueOnce({ settled: false })
      .mockResolvedValue({ settled: true })
    open()

    fireEvent.click(withdrawButton())
    await pass(7_000)

    expect(
      screen.getByRole('heading', { name: 'You won.' })
    ).toBeInTheDocument()
    expect(mocks.lookupInvoice).toHaveBeenCalledTimes(3)
    expect(mocks.toast.error).not.toHaveBeenCalled()
  })

  it('shows a claim that has not settled in time as on its way, not as failed', async () => {
    useClock()
    mocks.lookupInvoice.mockResolvedValue({ settled: false })
    open()

    fireEvent.click(withdrawButton())
    await pass(48_000)

    expect(
      screen.getByRole('heading', { name: 'Prize on its way' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        "The claim is in. They'll join your balance once the sender pays."
      )
    ).toBeInTheDocument()
    // The voucher was handed in once and cannot be handed in again.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Withdraw/ })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledTimes(1)
  })

  describe('when the voucher service gives no answer', () => {
    const LOST = [
      ['the connection drops', new LnurlError('x', 'withdrawUnreachable')],
      ['a gateway times out', new LnurlError('x', 'withdrawStatus', 504)],
      ['the answer cannot be read', new LnurlError('x', 'invalidResponse')]
    ] as const
    const UNKNOWN = 'We don’t know if it went through yet.'

    it.each(LOST)(
      'says the outcome is not known when %s, and offers no new claim',
      async (_label, lost) => {
        useClock()
        mocks.submitLnurlWithdraw.mockRejectedValue(lost)
        mocks.lookupInvoice.mockResolvedValue({ settled: false })
        open()

        fireEvent.click(withdrawButton())
        await pass(48_000)

        expect(screen.getByRole('alert')).toHaveTextContent(UNKNOWN)
        expect(screen.queryByRole('button', { name: /^Withdraw/ })).toBeNull()
        expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
        expect(screen.queryByText('Prize on its way')).toBeNull()
        expect(mocks.toast.error).not.toHaveBeenCalled()
        expect(
          screen.getByRole('link', { name: 'Back to wallet' })
        ).toHaveAttribute('href', '/wallet')
      }
    )

    it('checks again with the same invoice, and takes no refusal as proof that the first try failed', async () => {
      useClock()
      mocks.submitLnurlWithdraw
        .mockRejectedValueOnce(LOST[0][1])
        .mockRejectedValue(new LnurlError('This voucher was already used'))
      mocks.lookupInvoice.mockResolvedValue({ settled: false })
      open()
      fireEvent.click(withdrawButton())
      await pass(48_000)

      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      await pass(48_000)

      expect(screen.getByRole('alert')).toHaveTextContent(UNKNOWN)
      expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
      expect(
        mocks.submitLnurlWithdraw.mock.calls.map(([, , bolt11]) => bolt11)
      ).toEqual(['lnbc1claim', 'lnbc1claim'])

      mocks.lookupInvoice.mockResolvedValue({ settled: true })
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      await pass(100)

      expect(
        screen.getByRole('heading', { name: 'You won.' })
      ).toBeInTheDocument()
      expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
    })
  })

  it('does not show the next voucher as claimed when the previous one settles late', async () => {
    let settle!: (status: { settled: boolean }) => void
    mocks.lookupInvoice.mockReturnValue(
      new Promise(resolve => (settle = resolve))
    )
    const first = open()
    fireEvent.click(withdrawButton())
    await waitFor(() => expect(mocks.lookupInvoice).toHaveBeenCalled())
    first.unmount()

    open({ k1: 'k1-next', minWithdrawableSats: 500, maxWithdrawableSats: 500 })
    await act(async () => {
      settle({ settled: true })
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(
      screen.getByRole('button', { name: 'Withdraw 500 sats' })
    ).toBeEnabled()
    expect(mocks.submitLnurlWithdraw).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when the user left before the claim failed', async () => {
    useClock()
    let fail: (reason: Error) => void = () => undefined
    mocks.submitLnurlWithdraw.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject
      })
    )
    const { unmount } = open()
    fireEvent.click(withdrawButton())
    await pass(100)

    unmount()
    await act(async () => {
      fail(new LnurlError('rejected', 'rejected'))
    })

    expect(mocks.toast.error).not.toHaveBeenCalled()
  })
})

describe('WithdrawScreen · developer preview', () => {
  it('plays a claim of the requested size, replayable, on a development build', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    window.history.replaceState({}, '', '/wallet/withdraw?previewClaim=2100')
    render(<WithdrawScreen />)

    expect(
      await screen.findByRole('heading', { name: 'You won.' })
    ).toBeInTheDocument()
    expect(screen.getByText('+2,100 sats')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replay' })).toBeInTheDocument()
    expect(mocks.router.replace).not.toHaveBeenCalled()
    // Nothing real is claimed.
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
    expect(mocks.submitLnurlWithdraw).not.toHaveBeenCalled()
  })

  it.each(['abc', '0', '-5'])(
    'ignores a preview amount of %s',
    async amount => {
      vi.stubEnv('NODE_ENV', 'development')
      window.history.replaceState(
        {},
        '',
        `/wallet/withdraw?previewClaim=${amount}`
      )
      render(<WithdrawScreen />)

      await waitFor(() =>
        expect(mocks.router.replace).toHaveBeenCalledWith('/wallet')
      )
      expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
    }
  )

  it('is not available outside a development build', () => {
    window.history.replaceState({}, '', '/wallet/withdraw?previewClaim=2100')
    render(<WithdrawScreen />)

    expect(mocks.router.replace).toHaveBeenCalledWith('/wallet')
    expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
  })
})
