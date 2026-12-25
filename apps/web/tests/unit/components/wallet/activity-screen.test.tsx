import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NwcTransaction } from '@/lib/client/nwc'
import type { NwcTransactionEvent } from '@/lib/client/use-nwc-balance'

const NWC = 'nostr+walletconnect://activity-wallet'

const mocks = vi.hoisted(() => ({
  me: null as { effectiveNwcString: string | null; nwcString: string } | null,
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
  return { useRouter: () => router, usePathname: () => '/wallet/activity' }
})

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.me,
    loading: false,
    error: null,
    refetch: async () => undefined
  })
}))

// The relay connection of the wallet layout: the test plays its payment
// notifications through the real provider.
vi.mock('@/lib/client/use-nwc-balance', () => ({
  useNwcBalance: (
    _nwc: string | null,
    opts?: { onTransaction?: (tx: NwcTransactionEvent) => void }
  ) => {
    mocks.emitPayment = opts?.onTransaction ?? null
    return {
      sats: 1000,
      loading: false,
      error: null,
      refetch: () => {},
      updatedAt: null,
      status: 'connected',
      fromCache: false
    }
  }
}))

vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  listTransactions: mocks.listTransactions
}))

vi.mock('@/lib/client/payment-sound', () => ({
  playPaymentCueSound: vi.fn()
}))

import { ActivityScreen } from '@/components/wallet/activity/activity-screen'
import { WalletNwcProvider } from '@/components/wallet/nwc-provider'
import {
  clearAll,
  readRecent,
  upsertMany
} from '@/lib/client/cache/activity-cache'
import { nwcCacheKey } from '@/lib/client/cache/key'

const NOW = Date.now()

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

const page = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => tx(from + i))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderScreen() {
  return render(
    <WalletNwcProvider>
      <ActivityScreen />
    </WalletNwcProvider>
  )
}

const row = (i: number) =>
  screen.findByRole('link', {
    name: `Payment ${i}, +${(100 + i).toLocaleString()} sats`
  })
const rows = () => screen.queryAllByRole('link', { name: /^Payment \d+,/ })

type IntersectionCallback = (
  entries: { isIntersecting: boolean; target: Element }[]
) => void

// Row links and the bottom-of-list sentinel both watch the viewport.
const observed = new Map<Element, IntersectionCallback>()
class FakeIntersectionObserver {
  constructor(private callback: IntersectionCallback) {}
  observe(target: Element) {
    observed.set(target, this.callback)
  }
  unobserve(target: Element) {
    observed.delete(target)
  }
  disconnect() {
    for (const [target, callback] of observed) {
      if (callback === this.callback) observed.delete(target)
    }
  }
}

/** Scrolls the bottom-of-list sentinel into view. */
async function scrollToEnd() {
  // The rows appear a few microtasks before the load counts as finished, and a
  // scroll during a load is ignored.
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  await act(async () => {
    for (const [target, callback] of observed) {
      if (/^Load(ing)? more/.test(target.textContent ?? '')) {
        callback([{ isIntersecting: true, target }])
      }
    }
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.me = { effectiveNwcString: NWC, nwcString: '' }
  // Reset, not clear: a page a failed test never consumed must not be served
  // to the next one.
  mocks.listTransactions.mockReset().mockResolvedValue([])
  observed.clear()
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  window.localStorage.clear()
  await clearAll()
})

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
})

describe('ActivityScreen states', () => {
  it('asks to connect a wallet and loads nothing when the user has none', async () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }

    renderScreen()

    expect(
      await screen.findByText(
        'Connect a wallet to see your transaction history.'
      )
    ).toBeInTheDocument()
    expect(mocks.listTransactions).not.toHaveBeenCalled()
  })

  it('shows a loading state until the wallet answers', async () => {
    const answer = deferred<NwcTransaction[]>()
    mocks.listTransactions.mockReturnValue(answer.promise)

    renderScreen()

    expect(await screen.findByText('Loading activity…')).toBeInTheDocument()
    await act(async () => answer.resolve([tx(1)]))

    expect(await row(1)).toBeInTheDocument()
    expect(screen.queryByText('Loading activity…')).toBeNull()
  })

  it('says there is no activity yet for a wallet without payments', async () => {
    renderScreen()

    expect(await screen.findByText('No activity yet.')).toBeInTheDocument()
    expect(mocks.listTransactions).toHaveBeenCalledExactlyOnceWith(NWC, {
      limit: 25
    })
  })

  it('shows what the wallet answered when loading fails and nothing is cached', async () => {
    mocks.listTransactions.mockRejectedValue(new Error('Wallet is locked'))

    renderScreen()

    expect(await screen.findByText('Wallet is locked')).toBeInTheDocument()
    expect(rows()).toHaveLength(0)
  })

  it('falls back to a generic message when the failure carries no reason', async () => {
    mocks.listTransactions.mockRejectedValue('boom')

    renderScreen()

    expect(
      await screen.findByText('Failed to load activity')
    ).toBeInTheDocument()
  })

  it('keeps the Transfers filter disabled', async () => {
    renderScreen()

    expect(screen.getByRole('button', { name: 'Transfers' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'All' })).toBeEnabled()
    await screen.findByText('No activity yet.')
  })
})

describe('ActivityScreen list', () => {
  it('lists payments newest first, each linking to its detail', async () => {
    mocks.listTransactions.mockResolvedValue([
      tx(30, { type: 'outgoing', description: 'Pizza' }),
      tx(1)
    ])

    renderScreen()

    const first = await row(1)
    expect(first).toHaveAttribute('href', '/wallet/activity/hash-1')
    const pizza = screen.getByRole('link', {
      name: `Pizza, −${(130).toLocaleString()} sats`
    })
    expect(
      first.compareDocumentPosition(pizza) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.getByText('You’ve reached the end.')).toBeInTheDocument()
  })

  it('groups payments under Today, Yesterday, the weekday and the date', async () => {
    const daysAgo = (days: number, year?: number) => {
      const d = new Date()
      d.setDate(d.getDate() - days)
      if (year) d.setFullYear(year)
      return d.getTime()
    }
    const at = (i: number, ms: number) =>
      tx(i, { settledAt: ms, createdAt: ms })
    const threeDays = daysAgo(3)
    const lastMonth = daysAgo(40)
    const longAgo = daysAgo(0, 2020)
    mocks.listTransactions.mockResolvedValue([
      at(1, NOW),
      at(2, daysAgo(1)),
      at(3, threeDays),
      at(4, lastMonth),
      at(5, longAgo)
    ])

    renderScreen()

    await row(1)
    const section = (name: string) =>
      screen.getByRole('heading', { name }).closest('section')!
    expect(within(section('Today')).getAllByRole('link')).toHaveLength(1)
    expect(
      within(section('Yesterday')).getByRole('link', { name: /^Payment 2,/ })
    ).toBeInTheDocument()
    expect(
      within(
        section(
          new Date(threeDays).toLocaleDateString('en', { weekday: 'long' })
        )
      ).getByRole('link', { name: /^Payment 3,/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', {
        name: new Date(longAgo).toLocaleDateString('en', {
          day: 'numeric',
          month: 'short',
          year: 'numeric'
        })
      })
    ).toBeInTheDocument()
  })

  it('shows demo activity in preview mode without a wallet', async () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }
    window.history.replaceState({}, '', '/wallet/activity?preview=1')

    renderScreen()

    expect(
      await screen.findByRole('link', { name: /^Coffee,/ })
    ).toHaveAttribute('href', expect.stringContaining('preview=1'))
  })
})

describe('ActivityScreen offline cache', () => {
  it('paints the cached history while the wallet is still answering', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx(5)])
    const answer = deferred<NwcTransaction[]>()
    mocks.listTransactions.mockReturnValue(answer.promise)

    renderScreen()

    expect(await row(5)).toBeInTheDocument()
    await act(async () =>
      answer.resolve([tx(1), tx(5, { description: 'Payment 5 (settled)' })])
    )

    // The live answer replaces the cached copy of the same payment.
    expect(
      await screen.findByRole('link', { name: /^Payment 5 \(settled\),/ })
    ).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: /^Payment \d/ })).toHaveLength(2)
  })

  it('keeps the cached history and says why when the wallet cannot be reached', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx(5)])
    mocks.listTransactions.mockRejectedValue(new Error('Relay unreachable'))

    renderScreen()

    expect(await row(5)).toBeInTheDocument()
    expect(await screen.findByText('Relay unreachable')).toBeInTheDocument()
  })

  it.each([
    ['before the cached rows', false],
    ['after the cached rows', true]
  ])(
    'keeps the history open-ended when the failure arrives %s',
    async (_label, rowsFirst) => {
      await upsertMany(nwcCacheKey(NWC), [tx(5)])
      const answer = deferred<NwcTransaction[]>()
      mocks.listTransactions.mockReturnValue(answer.promise)
      const fail = () =>
        act(async () => answer.reject(new Error('Relay unreachable')))

      renderScreen()
      if (rowsFirst) {
        await row(5)
        await fail()
      } else {
        await fail()
        await row(5)
      }

      expect(await screen.findByText('Relay unreachable')).toBeInTheDocument()
      expect(screen.queryByText('You’ve reached the end.')).toBeNull()

      // The wallet is back: older payments load from the cached one on.
      mocks.listTransactions.mockResolvedValue([tx(6)])
      await scrollToEnd()
      expect(await row(6)).toBeInTheDocument()
    }
  )

  it('gets the newest payments too once the wallet answers again', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx(5)])
    mocks.listTransactions.mockRejectedValueOnce(new Error('Relay unreachable'))
    renderScreen()
    await row(5)
    await screen.findByText('Relay unreachable')

    mocks.listTransactions
      .mockResolvedValueOnce([tx(6)])
      .mockResolvedValueOnce([tx(1), tx(5), tx(6)])
    await scrollToEnd()

    expect(await row(1)).toBeInTheDocument()
    expect(rows()).toHaveLength(3)
    expect(screen.queryByText('Relay unreachable')).toBeNull()
    expect(screen.getByText('You’ve reached the end.')).toBeInTheDocument()

    // The same after it fails another time.
    mocks.listTransactions.mockRejectedValueOnce(new Error('Relay unreachable'))
    await act(async () =>
      mocks.emitPayment?.({
        type: 'incoming',
        amountSats: 100,
        feesPaidSats: 0,
        description: 'Payment 0',
        paymentHash: 'hash-0',
        settledAt: NOW
      })
    )
    await screen.findByText('Relay unreachable')
    mocks.listTransactions
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([tx(0)])
    await scrollToEnd()

    expect(await row(0)).toBeInTheDocument()
    expect(screen.queryByText('Relay unreachable')).toBeNull()
  })

  it('does not go round when only the newest page keeps failing', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx(5)])
    mocks.listTransactions.mockImplementation(async (_nwc, { until }) => {
      if (until) return []
      throw new Error('Relay unreachable')
    })
    renderScreen()
    await row(5)

    for (let i = 0; i < 6; i++) await scrollToEnd()

    // First page, next page, one retry, and the next page it reopened.
    expect(mocks.listTransactions).toHaveBeenCalledTimes(4)
    expect(screen.getByText('Relay unreachable')).toBeInTheDocument()
  })

  it('stores the loaded page for the next cold start', async () => {
    mocks.listTransactions.mockResolvedValue([tx(1), tx(2)])

    renderScreen()
    await row(1)

    await waitFor(async () =>
      expect(
        (await readRecent(nwcCacheKey(NWC), 25)).map(t => t.paymentHash)
      ).toEqual(['hash-1', 'hash-2'])
    )
  })
})

describe('ActivityScreen when the wallet changes while it is open', () => {
  const OTHER = 'nostr+walletconnect://another-wallet'

  function switchWallet(view: ReturnType<typeof renderScreen>) {
    mocks.me = { effectiveNwcString: OTHER, nwcString: '' }
    view.rerender(
      <WalletNwcProvider>
        <ActivityScreen />
      </WalletNwcProvider>
    )
  }

  it('drops an answer of the previous wallet that arrives late', async () => {
    const previous = deferred<NwcTransaction[]>()
    mocks.listTransactions.mockImplementation((nwc: string) =>
      nwc === NWC ? previous.promise : Promise.resolve([tx(2)])
    )
    const view = renderScreen()
    await waitFor(() => expect(mocks.listTransactions).toHaveBeenCalledOnce())

    switchWallet(view)
    await row(2)
    await act(async () => previous.resolve([tx(1)]))

    expect(rows()).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /^Payment 1,/ })).toBeNull()
  })

  it('shows only the payments of the new wallet, and pages it from its own oldest one', async () => {
    mocks.listTransactions.mockResolvedValueOnce([tx(1), tx(40)])
    const view = renderScreen()
    await row(40)
    expect(screen.getByText('You’ve reached the end.')).toBeInTheDocument()

    const answer = deferred<NwcTransaction[]>()
    mocks.listTransactions.mockReturnValueOnce(answer.promise)
    switchWallet(view)

    // Nothing of the old wallet while the new one is still answering.
    expect(await screen.findByText('Loading activity…')).toBeInTheDocument()
    expect(rows()).toHaveLength(0)

    await act(async () => answer.resolve(page(2, 25)))
    await row(26)
    expect(rows()).toHaveLength(25)

    await scrollToEnd()
    expect(mocks.listTransactions).toHaveBeenLastCalledWith(OTHER, {
      limit: 25,
      until: Math.floor(tx(26).createdAt / 1000) - 1
    })
  })

  it('drops the old wallet’s next page when it arrives after the change', async () => {
    const late = deferred<NwcTransaction[]>()
    mocks.listTransactions
      .mockResolvedValueOnce(page(1, 25))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce([tx(50)])
    const view = renderScreen()
    await row(25)
    await scrollToEnd()

    switchWallet(view)
    await row(50)
    await act(async () => late.resolve([tx(26)]))

    expect(rows()).toHaveLength(1)
    expect(screen.queryByText('Loading more…')).toBeNull()
  })
})

describe('ActivityScreen paging', () => {
  it('loads the next page from before the oldest payment when the end scrolls into view', async () => {
    mocks.listTransactions
      .mockResolvedValueOnce(page(1, 25))
      .mockResolvedValueOnce([tx(25), tx(26), tx(27)])

    renderScreen()
    await row(25)
    expect(screen.queryByText('You’ve reached the end.')).toBeNull()

    await scrollToEnd()

    expect(await row(27)).toBeInTheDocument()
    expect(mocks.listTransactions).toHaveBeenLastCalledWith(NWC, {
      limit: 25,
      until: Math.floor(tx(25).createdAt / 1000) - 1
    })
    // The wallet repeated the boundary payment: it is listed once.
    expect(rows()).toHaveLength(27)
    expect(screen.getByText('You’ve reached the end.')).toBeInTheDocument()
  })

  it('requests the next page once while it is still loading', async () => {
    const next = deferred<NwcTransaction[]>()
    mocks.listTransactions
      .mockResolvedValueOnce(page(1, 25))
      .mockReturnValueOnce(next.promise)

    renderScreen()
    await row(25)

    await scrollToEnd()
    expect(await screen.findByText('Loading more…')).toBeInTheDocument()
    await scrollToEnd()
    await act(async () => next.resolve(page(26, 2)))

    expect(await row(27)).toBeInTheDocument()
    expect(mocks.listTransactions).toHaveBeenCalledTimes(2)
  })

  it('keeps the loaded payments and shows the error when the next page fails', async () => {
    mocks.listTransactions
      .mockResolvedValueOnce(page(1, 25))
      .mockRejectedValueOnce(new Error('Wallet went away'))

    renderScreen()
    await row(25)
    await scrollToEnd()

    expect(await screen.findByText('Wallet went away')).toBeInTheDocument()
    expect(rows()).toHaveLength(25)
    expect(screen.queryByText('Loading more…')).toBeNull()
    expect(screen.queryByText('You’ve reached the end.')).toBeNull()
  })
})

describe('ActivityScreen live payments', () => {
  it('reloads the list when the wallet reports a new payment', async () => {
    mocks.listTransactions
      .mockResolvedValueOnce([tx(2)])
      .mockResolvedValueOnce([tx(1), tx(2)])
    const user = userEvent.setup()

    renderScreen()
    await row(2)

    await act(async () =>
      mocks.emitPayment?.({
        type: 'incoming',
        amountSats: 101,
        feesPaidSats: 0,
        description: 'Payment 1',
        paymentHash: 'hash-1',
        settledAt: NOW
      })
    )

    expect(await row(1)).toBeInTheDocument()
    expect(mocks.listTransactions).toHaveBeenCalledTimes(2)
    // Still on the same screen: the header and the tab bar are there.
    expect(
      screen.getByRole('heading', { name: 'Activity' })
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'All' }))
    expect(rows()).toHaveLength(2)
  })
})
