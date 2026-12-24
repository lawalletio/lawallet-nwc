import {
  act,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NwcTransaction } from '@/lib/client/nwc/transactions'

// Complements activity-detail-screen.test.tsx (how a known receipt renders,
// back/done/share): where the receipt comes from when it is not in memory,
// and paying the same recipient again.
const NWC = 'nostr+walletconnect://detail-wallet'
const HASH = 'a591a6d40bf420404a011733cfb7b190d62c65bf0bcda32b57b277d9ad9f146e'

const mocks = vi.hoisted(() => ({
  me: null as { effectiveNwcString: string | null; nwcString: string } | null,
  meLoading: false,
  replace: vi.fn(),
  push: vi.fn(),
  lookupTransaction: vi.fn()
}))

vi.mock('next/navigation', () => {
  const router = {
    replace: mocks.replace,
    push: mocks.push,
    back: vi.fn(),
    prefetch: vi.fn()
  }
  return { useRouter: () => router }
})

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.me,
    loading: mocks.meLoading,
    error: null,
    refetch: async () => undefined
  })
}))

vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  lookupTransaction: mocks.lookupTransaction
}))

vi.mock('@/lib/client/use-yadio-ticker', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/use-yadio-ticker')>()),
  useYadioRates: () => ({
    rates: { USD: 100_000 },
    btcUsd: 100_000,
    fetchedAt: Date.now(),
    loading: false,
    error: null
  })
}))

import { ActivityDetailScreen } from '@/components/wallet/activity/activity-detail-screen'
import {
  __resetActivityDetailStoreForTests,
  rememberActivityTx
} from '@/lib/client/activity-detail-store'
import {
  clearAll,
  readByPaymentHash,
  upsertMany
} from '@/lib/client/cache/activity-cache'
import { nwcCacheKey } from '@/lib/client/cache/key'
import { __resetCurrenciesCacheForTests } from '@/lib/client/currencies-store'
import {
  __resetPaymentDestinationsForTests,
  rememberPaymentDestination
} from '@/lib/client/payment-destinations'
import {
  resetAllFlows,
  sendActions,
  useSendFlow
} from '@/lib/client/wallet-flow-store'

function tx(over: Partial<NwcTransaction> = {}): NwcTransaction {
  return {
    type: 'incoming',
    amountSats: 21_000,
    feesPaidSats: 0,
    description: 'Coffee',
    paymentHash: HASH,
    preimage: 'e'.repeat(64),
    settledAt: 1_726_747_200_000,
    createdAt: 1_726_747_200_000,
    state: 'settled',
    ...over
  }
}

const sendFlow = () => renderHook(() => useSendFlow()).result.current

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.me = { effectiveNwcString: NWC, nwcString: '' }
  mocks.meLoading = false
  mocks.lookupTransaction.mockResolvedValue(null)
  window.localStorage.clear()
  __resetActivityDetailStoreForTests()
  __resetCurrenciesCacheForTests()
  __resetPaymentDestinationsForTests()
  resetAllFlows()
  await clearAll()
})

describe('ActivityDetailScreen receipt source', () => {
  it('asks the wallet for a payment it has no local copy of and keeps it for next time', async () => {
    mocks.lookupTransaction.mockResolvedValue(tx())

    render(<ActivityDetailScreen paymentHash={HASH} />)

    expect(screen.getByText('Loading transaction…')).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { name: 'Payment received' })
    ).toBeInTheDocument()
    expect(mocks.lookupTransaction).toHaveBeenCalledExactlyOnceWith(NWC, HASH)
    await waitFor(async () =>
      expect(await readByPaymentHash(nwcCacheKey(NWC), HASH)).toMatchObject({
        paymentHash: HASH,
        amountSats: 21_000
      })
    )
  })

  it('replaces a cached pending receipt with the settled one the wallet reports', async () => {
    await upsertMany(nwcCacheKey(NWC), [
      tx({ state: 'pending', settledAt: null, preimage: null })
    ])
    let answer!: (live: NwcTransaction | null) => void
    mocks.lookupTransaction.mockReturnValue(
      new Promise<NwcTransaction | null>(resolve => (answer = resolve))
    )

    render(<ActivityDetailScreen paymentHash={HASH} />)
    expect(
      await screen.findByRole('heading', { name: 'Payment pending' })
    ).toBeInTheDocument()
    await act(async () => answer(tx()))

    expect(
      await screen.findByRole('heading', { name: 'Payment received' })
    ).toBeInTheDocument()
  })

  it('keeps the cached receipt when the wallet no longer knows the payment', async () => {
    await upsertMany(nwcCacheKey(NWC), [tx()])

    render(<ActivityDetailScreen paymentHash={HASH} />)

    expect(
      await screen.findByRole('heading', { name: 'Payment received' })
    ).toBeInTheDocument()
    await waitFor(() => expect(mocks.lookupTransaction).toHaveBeenCalled())
    expect(screen.queryByText('Transaction not found.')).toBeNull()
  })

  it('finds a payment whose hash arrives URL-encoded with stray spaces', async () => {
    mocks.lookupTransaction.mockResolvedValue(tx())

    render(<ActivityDetailScreen paymentHash={`%20${HASH}%20`} />)

    await screen.findByRole('heading', { name: 'Payment received' })
    expect(mocks.lookupTransaction).toHaveBeenCalledExactlyOnceWith(NWC, HASH)
  })

  it('keeps loading while the profile is loading, then looks the payment up', async () => {
    mocks.me = null
    mocks.meLoading = true
    mocks.lookupTransaction.mockResolvedValue(tx())

    const view = render(<ActivityDetailScreen paymentHash={HASH} />)
    await act(async () => {})

    expect(screen.getByText('Loading transaction…')).toBeInTheDocument()
    expect(screen.queryByText('Transaction not found.')).toBeNull()
    expect(mocks.lookupTransaction).not.toHaveBeenCalled()

    mocks.me = { effectiveNwcString: NWC, nwcString: '' }
    mocks.meLoading = false
    view.rerender(<ActivityDetailScreen paymentHash={HASH} />)

    expect(
      await screen.findByRole('heading', { name: 'Payment received' })
    ).toBeInTheDocument()
  })

  it('says the payment was not found for a user without a wallet', async () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }
    const user = userEvent.setup()

    render(<ActivityDetailScreen paymentHash={HASH} />)

    expect(
      await screen.findByText('Transaction not found.')
    ).toBeInTheDocument()
    expect(mocks.lookupTransaction).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Back to activity' }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/activity')
  })

  it('says not found for a blank payment hash without asking the wallet', async () => {
    render(<ActivityDetailScreen paymentHash="%20" />)

    expect(
      await screen.findByText('Transaction not found.')
    ).toBeInTheDocument()
    expect(mocks.lookupTransaction).not.toHaveBeenCalled()
  })
})

describe('ActivityDetailScreen proof', () => {
  it('does not offer a preimage that only repeats the payment hash of a received payment', async () => {
    rememberActivityTx(tx({ preimage: HASH }))

    render(<ActivityDetailScreen paymentHash={HASH} />)

    await screen.findByRole('heading', { name: 'Payment received' })
    expect(screen.queryByRole('button', { name: 'Show preimage' })).toBeNull()
  })
})

describe('ActivityDetailScreen send again', () => {
  const sent = (over: Partial<NwcTransaction> = {}) =>
    tx({
      type: 'outgoing',
      feesPaidSats: 3,
      description: 'satoshi@example.com',
      ...over
    })

  it('starts a fresh send to the Lightning address the payment went to', async () => {
    rememberActivityTx(sent())
    sendActions.setAmount(500)
    sendActions.setComment('old note')
    const user = userEvent.setup()
    render(<ActivityDetailScreen paymentHash={HASH} />)

    await user.click(
      await screen.findByRole('button', {
        name: 'Send again to satoshi@example.com'
      })
    )

    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
    expect(sendFlow()).toMatchObject({
      amountSats: null,
      comment: '',
      recipient: {
        raw: 'satoshi@example.com',
        destination: { kind: 'lnurl-pay', address: 'satoshi@example.com' }
      }
    })
  })

  it('uses the address and note saved when the payment was sent', async () => {
    rememberActivityTx(sent({ description: 'Order #1234' }))
    rememberPaymentDestination(HASH, {
      address: 'bob@example.com',
      name: null,
      avatarUrl: null,
      comment: 'Thanks for lunch'
    })
    const user = userEvent.setup()
    render(<ActivityDetailScreen paymentHash={HASH} />)

    await user.click(
      await screen.findByRole('button', {
        name: 'Send again to bob@example.com'
      })
    )

    expect(screen.getByText('Thanks for lunch')).toBeInTheDocument()
    expect(sendFlow().recipient?.raw).toBe('bob@example.com')
  })

  it('offers no send again for a payment that did not go to an address', async () => {
    rememberActivityTx(sent({ description: 'Order #1234' }))

    render(<ActivityDetailScreen paymentHash={HASH} />)

    await screen.findByRole('heading', { name: 'Payment sent' })
    expect(screen.getByText('Order #1234')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Send again/ })).toBeNull()
  })

  it('offers no send again on a received payment whose note is an address', async () => {
    rememberActivityTx(tx({ description: 'satoshi@example.com' }))

    render(<ActivityDetailScreen paymentHash={HASH} />)

    await screen.findByRole('heading', { name: 'Payment received' })
    expect(screen.queryByRole('button', { name: /^Send again/ })).toBeNull()
  })

  it('opens the send screen empty when the saved address can no longer be parsed', async () => {
    rememberActivityTx(sent({ description: 'Order #1234' }))
    rememberPaymentDestination(HASH, {
      address: 'not an address',
      name: null,
      avatarUrl: null,
      comment: null
    })
    const user = userEvent.setup()
    render(<ActivityDetailScreen paymentHash={HASH} />)

    await user.click(
      await screen.findByRole('button', {
        name: 'Send again to not an address'
      })
    )

    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/wallet/send')
    expect(sendFlow().recipient).toBeNull()
  })
})
