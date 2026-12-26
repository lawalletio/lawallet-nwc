import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NwcTransaction } from '@/lib/client/nwc'
import type {
  NwcBalanceState,
  NwcTransactionEvent
} from '@/lib/client/use-nwc-balance'

const NWC = 'nostr+walletconnect://home-wallet'
const PUBKEY = 'a'.repeat(60) + 'beef'
const ADDRESS = 'alice@example.com'

interface Me {
  userId: string
  lightningAddress: string | null
  nwcString: string
  effectiveNwcString: string | null
  primaryAddressMode: string | null
  primaryUsername: string | null
}

const mocks = vi.hoisted(() => ({
  me: null as unknown,
  meLoading: false,
  settings: {} as Record<string, string>,
  role: 'USER' as string | null,
  profile: null as { picture?: string } | null,
  balance: null as unknown,
  logout: vi.fn(),
  refetchBalance: vi.fn(),
  listTransactions: vi.fn(),
  emitPayment: null as ((tx: NwcTransactionEvent) => void) | null
}))

vi.mock('next/navigation', () => {
  const router = {
    replace: vi.fn(),
    push: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn()
  }
  return { useRouter: () => router, usePathname: () => '/wallet' }
})

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    status: 'authenticated',
    pubkey: PUBKEY,
    role: mocks.role,
    logout: mocks.logout,
    signer: null,
    requestSigner: vi.fn()
  })
}))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: (path: string | null) => ({
    data: path === '/api/users/me' ? mocks.me : null,
    loading: path === '/api/users/me' ? mocks.meLoading : false,
    error: null,
    refetch: async () => undefined
  })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: mocks.settings, loading: false, error: null })
}))

// The relay connection of the wallet layout: the test sets the balance it
// reports and plays its payment notifications through the real provider.
vi.mock('@/lib/client/use-nwc-balance', () => ({
  useNwcBalance: (
    _nwc: string | null,
    opts?: { onTransaction?: (tx: NwcTransactionEvent) => void }
  ) => {
    mocks.emitPayment = opts?.onTransaction ?? null
    return mocks.balance
  }
}))

vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  listTransactions: mocks.listTransactions
}))

vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({
    profile: mocks.profile,
    loading: false,
    updateProfile: vi.fn()
  })
}))

// Relays are never asked: the claim prompt has its own test file.
vi.mock('@/lib/client/nostr-publish', () => ({
  fetchIdentityClaims: () => new Promise(() => {}),
  setNip05Claim: vi.fn()
}))

vi.mock('@/lib/client/use-yadio-ticker', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/use-yadio-ticker')>()),
  useYadioRates: () => ({
    rates: { USD: 100_000, ARS: 100_000_000 },
    btcUsd: 100_000,
    fetchedAt: Date.now(),
    loading: false,
    error: null
  })
}))

vi.mock('@/lib/client/payment-sound', () => ({
  playPaymentCueSound: vi.fn()
}))

import { HomeScreen } from '@/components/wallet/home-screen'
import { WalletNwcProvider } from '@/components/wallet/nwc-provider'
import {
  dismissActivationBonus,
  rememberActivationBonus
} from '@/lib/client/activation-bonus-notice'
import { clearAll, upsertMany } from '@/lib/client/cache/activity-cache'
import { nwcCacheKey } from '@/lib/client/cache/key'
import {
  __resetCurrenciesCacheForTests,
  currenciesActions
} from '@/lib/client/currencies-store'
import { writeClaimStatus } from '@/lib/client/nip05-claim-status'

const NOW = Date.now()
const fiat = (value: number) =>
  value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })

function setMe(over: Partial<Me> = {}) {
  mocks.me = {
    userId: 'user-1',
    lightningAddress: ADDRESS,
    nwcString: NWC,
    effectiveNwcString: NWC,
    primaryAddressMode: 'DEFAULT_NWC',
    primaryUsername: 'alice',
    ...over
  }
}

function setBalance(over: Partial<NwcBalanceState> = {}) {
  mocks.balance = {
    sats: 21_000,
    loading: false,
    error: null,
    refetch: mocks.refetchBalance,
    updatedAt: NOW,
    status: 'connected',
    fromCache: false,
    ...over
  }
}

/** A settled incoming payment, `i` minutes old. */
function tx(i: number, over: Partial<NwcTransaction> = {}): NwcTransaction {
  return {
    type: 'incoming',
    amountSats: 100 + i,
    feesPaidSats: 0,
    description: `Payment ${i}`,
    paymentHash: `hash-${i}`,
    preimage: null,
    settledAt: NOW - i * 60_000,
    createdAt: NOW - i * 60_000,
    state: 'settled',
    ...over
  }
}

function renderHome() {
  return render(
    <WalletNwcProvider>
      <HomeScreen />
    </WalletNwcProvider>
  )
}

/** The account now uses another wallet while the home screen stays open. */
function switchWallet(view: ReturnType<typeof renderHome>) {
  const other = 'nostr+walletconnect://another-wallet'
  setMe({ nwcString: other, effectiveNwcString: other })
  view.rerender(
    <WalletNwcProvider>
      <HomeScreen />
    </WalletNwcProvider>
  )
}

const activityRows = () =>
  screen.queryAllByRole('link', { name: /^Payment \d+,/ })

beforeEach(async () => {
  vi.clearAllMocks()
  setMe()
  setBalance()
  mocks.meLoading = false
  mocks.settings = {}
  mocks.role = 'USER'
  mocks.profile = null
  mocks.listTransactions.mockResolvedValue([])
  window.localStorage.clear()
  window.sessionStorage.clear()
  dismissActivationBonus()
  __resetCurrenciesCacheForTests()
  await clearAll()
})

afterEach(() => {
  window.history.replaceState({}, '', '/')
})

describe('HomeScreen header', () => {
  it('shows the Lightning address as a shortcut to receive and links to settings', async () => {
    renderHome()

    expect(
      screen.getByRole('link', { name: `Lightning address ${ADDRESS}` })
    ).toHaveAttribute('href', '/wallet/receive')
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/wallet/settings'
    )
    expect(screen.getByRole('img', { name: 'Community' })).toHaveAttribute(
      'src',
      '/logos/lawallet.svg'
    )
    await screen.findByText('No activity yet.')
  })

  it('offers the admin dashboard and a deliberate log out behind the avatar', async () => {
    const user = userEvent.setup()
    renderHome()

    await user.click(
      screen.getByRole('button', {
        name: `Account · ${PUBKEY.slice(0, 8)}…${PUBKEY.slice(-4)}`
      })
    )
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(
      await screen.findByRole('menuitem', { name: 'Admin dashboard' })
    ).toHaveAttribute('href', '/admin')

    await user.click(screen.getByRole('menuitem', { name: 'Log out' }))
    expect(mocks.logout).toHaveBeenCalledTimes(1)
  })

  it('offers only log out to a session without a role', async () => {
    mocks.role = null
    const user = userEvent.setup()
    renderHome()

    await user.click(screen.getByRole('button', { name: /^Account/ }))

    expect(
      await screen.findByRole('menuitem', { name: 'Log out' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('menuitem', { name: 'Admin dashboard' })
    ).toBeNull()
  })

  it('falls back to the community mark when the Nostr picture fails to load', async () => {
    mocks.profile = { picture: 'https://cdn.example/alice.png' }
    renderHome()
    const avatar = () =>
      within(screen.getByRole('button', { name: /^Account/ })).getByRole(
        'presentation'
      )
    expect(avatar()).toHaveAttribute('src', 'https://cdn.example/alice.png')

    fireEvent.error(avatar())

    expect(avatar()).toHaveAttribute('src', '/logos/lawallet-isotypo.svg')
    await screen.findByText('No activity yet.')
  })

  it('marks the avatar as verified once the address claim is on the Nostr key', async () => {
    writeClaimStatus(PUBKEY, ADDRESS, 'claimed')

    renderHome()

    expect(
      screen.getByRole('img', { name: `Verified as ${ADDRESS}` })
    ).toBeInTheDocument()
    await screen.findByText('No activity yet.')
  })
})

describe('HomeScreen balance', () => {
  it('shows the balance in sats with its value in the next currency', async () => {
    renderHome()

    expect(screen.getByText((21_000).toLocaleString())).toBeInTheDocument()
    expect(screen.getByText(`≈ ${fiat(21)} USD`)).toBeInTheDocument()
    await screen.findByText('No activity yet.')
  })

  it('switches the balance to the picked currency', async () => {
    const user = userEvent.setup()
    renderHome()

    await user.click(screen.getByRole('button', { name: 'USD' }))

    expect(screen.getByText(fiat(21))).toBeInTheDocument()
    expect(
      screen.getByText(`≈ ${(21_000).toLocaleString()} sats`)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'USD' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('shows a BTC balance with its significant digits apart from the leading zeros', async () => {
    currenciesActions.add('BTC')
    currenciesActions.select('BTC')

    renderHome()

    expect(screen.getByText('0.000')).toBeInTheDocument()
    expect(screen.getByText('21000')).toBeInTheDocument()
    await screen.findByText('No activity yet.')
  })

  it('hides the balance and its equivalent on request and shows them again', async () => {
    const user = userEvent.setup()
    renderHome()

    await user.click(screen.getByRole('button', { name: 'Hide balance' }))

    expect(screen.queryByText((21_000).toLocaleString())).toBeNull()
    expect(screen.queryByText(/≈/)).toBeNull()
    expect(screen.getByText('•••••')).toBeInTheDocument()
    const show = screen.getByRole('button', { name: 'Show balance' })
    expect(show).toHaveAttribute('aria-pressed', 'true')

    await user.click(show)
    expect(screen.getByText((21_000).toLocaleString())).toBeInTheDocument()
  })

  it('shows no number while the first balance is loading', async () => {
    setBalance({ sats: null, loading: true, status: 'connecting' })

    renderHome()

    // Neither a placeholder dash nor an error: the number is simply pending.
    expect(screen.queryByText('—')).toBeNull()
    expect(screen.queryByText(/≈/)).toBeNull()
    expect(screen.queryByText('Unavailable')).toBeNull()
    await screen.findByText('No activity yet.')
  })

  it('says the balance is unavailable and lets the user retry when the wallet is offline', async () => {
    setBalance({
      sats: null,
      error: new Error('failed to connect to any relay'),
      status: 'disconnected'
    })
    const user = userEvent.setup()
    renderHome()

    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Offline' }))
    expect(
      await screen.findByText(
        'Could not reach the wallet relay. Check your internet connection and try again.'
      )
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mocks.refetchBalance).toHaveBeenCalledTimes(1)
  })

  it('keeps the cached balance on screen when the relay fails', async () => {
    setBalance({
      sats: 21_000,
      error: new Error('reply timeout'),
      status: 'disconnected',
      fromCache: true
    })

    renderHome()

    expect(screen.getByText((21_000).toLocaleString())).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Relay error — tap for details' })
    ).toBeInTheDocument()
    await screen.findByText('No activity yet.')
  })
})

describe('HomeScreen card bonus note', () => {
  it('mentions the card activation bonus, refreshes the balance once and can be dismissed', async () => {
    rememberActivationBonus(2100)
    const user = userEvent.setup()
    const view = renderHome()

    expect(
      screen.getByText('Includes 2,100 sats from activating your card.')
    ).toBeInTheDocument()
    view.rerender(
      <WalletNwcProvider>
        <HomeScreen />
      </WalletNwcProvider>
    )
    expect(mocks.refetchBalance).toHaveBeenCalledTimes(1)

    await user.click(
      screen.getByRole('button', { name: 'Dismiss card bonus note' })
    )
    expect(screen.queryByText(/from activating your card/)).toBeNull()
  })

  it('shows no bonus note when no bonus was granted', async () => {
    renderHome()

    expect(screen.queryByText(/from activating your card/)).toBeNull()
    expect(mocks.refetchBalance).not.toHaveBeenCalled()
    await screen.findByText('No activity yet.')
  })
})

describe('HomeScreen actions', () => {
  it('enables Receive and Send for a user with an address and a wallet', async () => {
    renderHome()

    expect(screen.getByRole('link', { name: 'Receive' })).toHaveAttribute(
      'href',
      '/wallet/receive'
    )
    expect(screen.getByRole('link', { name: 'Send' })).toHaveAttribute(
      'href',
      '/wallet/send'
    )
    expect(screen.queryByText('No wallet connected')).toBeNull()
    expect(
      screen.queryByRole('link', { name: 'Claim your free Lightning address' })
    ).toBeNull()
    await screen.findByText('No activity yet.')
  })

  it('invites a user without an address to claim one and blocks Receive', () => {
    setMe({ lightningAddress: null })

    renderHome()

    expect(
      screen.getByRole('link', { name: 'Claim your free Lightning address' })
    ).toHaveAttribute('href', '/wallet/claim-username')
    expect(screen.getByRole('button', { name: 'Receive' })).toBeDisabled()
    expect(screen.getByRole('link', { name: 'Send' })).toBeInTheDocument()
  })

  it('points a user without a wallet to connect one and blocks both actions', () => {
    setMe({ nwcString: '', effectiveNwcString: null })
    setBalance({ sats: null, status: 'idle' })

    renderHome()

    expect(screen.getByText('No wallet connected')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Connect a wallet' })
    ).toHaveAttribute('href', '/wallet/settings/remote-wallets')
    expect(screen.getByRole('button', { name: 'Receive' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(
      screen.getByText('Connect a wallet to see your activity.')
    ).toBeInTheDocument()
    expect(mocks.listTransactions).not.toHaveBeenCalled()
  })

  it('lets a user without a wallet receive when wallets are created on demand', () => {
    setMe({ nwcString: '', effectiveNwcString: null })
    setBalance({ sats: null, status: 'idle' })
    mocks.settings = { lncurl_auto_create: 'true' }

    renderHome()

    expect(
      screen.getByText('Your wallet is created when you receive')
    ).toBeInTheDocument()
    expect(screen.queryByText('No wallet connected')).toBeNull()
    expect(screen.getByRole('link', { name: 'Receive' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('shows neither prompt while the profile is still loading', () => {
    mocks.me = null
    mocks.meLoading = true
    setBalance({ sats: null, loading: true, status: 'idle' })

    renderHome()

    expect(screen.queryByText('No wallet connected')).toBeNull()
    expect(
      screen.queryByRole('link', { name: 'Claim your free Lightning address' })
    ).toBeNull()
  })

  it.each([
    ['integration_bullbitcoin', true],
    ['integration_wapu', true],
    ['integration_alias', false]
  ])(
    'offers cash out to a bank account only with a provider (%s)',
    async (setting, offered) => {
      mocks.settings = { [setting]: 'true' }

      renderHome()

      const link = screen.queryByRole('link', {
        name: 'Cash out to a bank account (ARS)'
      })
      if (offered) expect(link).toHaveAttribute('href', '/wallet/cash-out')
      else expect(link).toBeNull()
      await screen.findByText('No activity yet.')
    }
  )

  it('does not offer cash out to a user without a wallet', () => {
    setMe({ nwcString: '', effectiveNwcString: null })
    mocks.settings = { integration_wapu: 'true' }

    renderHome()

    expect(
      screen.queryByRole('link', { name: 'Cash out to a bank account (ARS)' })
    ).toBeNull()
  })

  it('marks the tapped action as loading until the next screen takes over', async () => {
    // Stand in for the router: the click must not load another document.
    const stopNavigation = (event: Event) => event.preventDefault()
    document.addEventListener('click', stopNavigation)
    try {
      renderHome()
      const send = screen.getByRole('link', { name: 'Send' })

      fireEvent.click(send, { metaKey: true })
      expect(send).not.toHaveAttribute('aria-busy', 'true')

      fireEvent.click(send)
      expect(send).toHaveAttribute('aria-busy', 'true')
      expect(screen.getByRole('link', { name: 'Receive' })).not.toHaveAttribute(
        'aria-busy',
        'true'
      )
      await screen.findByText('No activity yet.')
    } finally {
      document.removeEventListener('click', stopNavigation)
    }
  })
})

describe('HomeScreen recent activity', () => {
  it('lists the five most recent payments, each opening its detail from home', async () => {
    mocks.listTransactions.mockResolvedValue(
      [6, 2, 7, 1, 4, 3, 5].map(i => tx(i))
    )

    renderHome()

    expect(
      await screen.findByRole('link', {
        name: `Payment 1, +${(101).toLocaleString()} sats`
      })
    ).toHaveAttribute('href', '/wallet/activity/hash-1?from=home')
    expect(
      activityRows().map(row => row.getAttribute('href')?.match(/hash-\d/)?.[0])
    ).toEqual(['hash-1', 'hash-2', 'hash-3', 'hash-4', 'hash-5'])
    expect(mocks.listTransactions).toHaveBeenCalledExactlyOnceWith(NWC, {
      limit: 5
    })
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/wallet/activity'
    )
  })

  it('shows a loading note until the wallet answers', async () => {
    let answer!: (list: NwcTransaction[]) => void
    mocks.listTransactions.mockReturnValue(
      new Promise<NwcTransaction[]>(resolve => (answer = resolve))
    )

    renderHome()

    expect(await screen.findByText('Loading activity…')).toBeInTheDocument()
    await act(async () => answer([]))
    expect(await screen.findByText('No activity yet.')).toBeInTheDocument()
  })

  it('says the activity could not be loaded when the wallet fails', async () => {
    mocks.listTransactions.mockRejectedValue(new Error('Relay unreachable'))

    renderHome()

    expect(
      await screen.findByText('Couldn’t load activity.')
    ).toBeInTheDocument()
  })

  it('shows the cached payments when the wallet cannot be reached', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx(3)])
    mocks.listTransactions.mockRejectedValue('offline')

    renderHome()

    expect(
      await screen.findByRole('link', { name: /^Payment 3,/ })
    ).toBeInTheDocument()
    expect(screen.queryByText('Couldn’t load activity.')).toBeNull()
  })

  it('drops an answer of the previous wallet that arrives after a wallet change', async () => {
    let answerPrevious!: (list: NwcTransaction[]) => void
    mocks.listTransactions.mockImplementation((nwc: string) =>
      nwc === NWC
        ? new Promise(resolve => {
            answerPrevious = resolve
          })
        : Promise.resolve([tx(2)])
    )
    const view = renderHome()
    await waitFor(() => expect(mocks.listTransactions).toHaveBeenCalledOnce())

    switchWallet(view)
    await screen.findByRole('link', { name: /^Payment 2,/ })
    await act(async () => answerPrevious([tx(1)]))

    expect(activityRows()).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /^Payment 1,/ })).toBeNull()
  })

  it('shows a payment the moment the wallet reports it and reloads the list', async () => {
    mocks.listTransactions.mockResolvedValueOnce([tx(2)])
    renderHome()
    await screen.findByRole('link', { name: /^Payment 2,/ })
    mocks.listTransactions.mockReturnValue(new Promise(() => {}))

    await act(async () =>
      mocks.emitPayment?.({
        type: 'incoming',
        amountSats: 500,
        feesPaidSats: 0,
        description: 'Live tip',
        paymentHash: 'hash-live',
        settledAt: Date.now()
      })
    )

    expect(
      screen.getByRole('link', {
        name: `Live tip, +${(500).toLocaleString()} sats`
      })
    ).toBeInTheDocument()
    expect(activityRows()).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent(
      `Received+${(500).toLocaleString()}`
    )
    await waitFor(() => expect(mocks.listTransactions).toHaveBeenCalledTimes(2))
  })

  it('shows only the payments of the new wallet once the wallet changes', async () => {
    mocks.listTransactions.mockResolvedValueOnce([tx(1), tx(2)])
    const view = renderHome()
    await waitFor(() => expect(activityRows()).toHaveLength(2))

    let answer!: (list: NwcTransaction[]) => void
    mocks.listTransactions.mockReturnValueOnce(
      new Promise<NwcTransaction[]>(resolve => {
        answer = resolve
      })
    )
    switchWallet(view)

    // Nothing of the old wallet while the new one is still answering.
    expect(activityRows()).toHaveLength(0)
    await act(async () => answer([tx(3)]))
    await waitFor(() => expect(activityRows()).toHaveLength(1))
    expect(screen.getByRole('link', { name: /^Payment 3,/ })).toBeVisible()
  })

  it('shows demo activity in preview mode', async () => {
    window.history.replaceState({}, '', '/wallet?preview=1')

    renderHome()

    expect(
      await screen.findByRole('link', { name: /^Coffee,/ })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/wallet/activity?preview=1'
    )
  })
})
