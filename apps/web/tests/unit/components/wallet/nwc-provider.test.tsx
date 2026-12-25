import { act, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NwcTransactionEvent } from '@/lib/client/use-nwc-balance'

const mocks = vi.hoisted(() => ({
  me: null as {
    effectiveNwcString: string | null
    nwcString: string
  } | null,
  connectedTo: [] as (string | null)[],
  refetch: vi.fn(),
  emitPayment: null as ((tx: NwcTransactionEvent) => void) | null
}))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.me,
    loading: false,
    error: null,
    refetch: async () => undefined
  })
}))

// The relay connection itself: the provider is what is under test.
vi.mock('@/lib/client/use-nwc-balance', () => ({
  useNwcBalance: (
    nwc: string | null,
    opts?: { onTransaction?: (tx: NwcTransactionEvent) => void }
  ) => {
    mocks.connectedTo.push(nwc)
    mocks.emitPayment = opts?.onTransaction ?? null
    return {
      sats: 4200,
      loading: false,
      error: null,
      refetch: mocks.refetch,
      updatedAt: 1,
      status: 'connected',
      fromCache: false
    }
  }
}))

vi.mock('@/lib/client/payment-sound', () => ({
  playPaymentCueSound: vi.fn()
}))

import {
  WalletNwcProvider,
  useWalletNwc,
  useWalletNwcOptional,
  useWalletNwcTransactions
} from '@/components/wallet/nwc-provider'
import { nwcCacheKey } from '@/lib/client/cache/key'
import {
  __resetSeenNotificationsForTests,
  hasSeenNotification
} from '@/lib/client/cache/nwc-notification-dedupe'

const ROUTED = 'nostr+walletconnect://address-routed-wallet'
const PRIMARY = 'nostr+walletconnect://primary-wallet'

const wrapper = ({ children }: { children: ReactNode }) => (
  <WalletNwcProvider>{children}</WalletNwcProvider>
)

function payment(over: Partial<NwcTransactionEvent> = {}): NwcTransactionEvent {
  return {
    type: 'incoming',
    amountSats: 2100,
    feesPaidSats: 0,
    description: 'Coffee',
    paymentHash: 'hash-1',
    settledAt: Date.now(),
    ...over
  }
}

const emit = (tx: NwcTransactionEvent) => act(() => mocks.emitPayment?.(tx))

function Listener({
  onPayment
}: {
  onPayment: (tx: NwcTransactionEvent) => void
}) {
  useWalletNwcTransactions(onPayment)
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.me = { effectiveNwcString: ROUTED, nwcString: PRIMARY }
  mocks.connectedTo = []
  window.localStorage.clear()
  __resetSeenNotificationsForTests()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  window.history.replaceState({}, '', '/')
})

describe('WalletNwcProvider connection', () => {
  it('connects to the wallet the primary address routes to and shares its balance', () => {
    const { result } = renderHook(() => useWalletNwc(), { wrapper })

    expect(mocks.connectedTo.at(-1)).toBe(ROUTED)
    expect(result.current).toMatchObject({
      nwcString: ROUTED,
      sats: 4200,
      status: 'connected',
      cue: null
    })
  })

  it('falls back to the primary wallet when the address is not routable', () => {
    mocks.me = { effectiveNwcString: null, nwcString: PRIMARY }

    const { result } = renderHook(() => useWalletNwc(), { wrapper })

    expect(result.current.nwcString).toBe(PRIMARY)
  })

  it('connects to nothing for a user without a wallet', () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }

    const { result } = renderHook(() => useWalletNwc(), { wrapper })

    expect(mocks.connectedTo.at(-1)).toBeNull()
    expect(result.current.nwcString).toBeNull()
  })

  it('follows the account to another wallet and files its payments under that one', () => {
    const { result, rerender } = renderHook(() => useWalletNwc(), { wrapper })
    expect(result.current.nwcString).toBe(ROUTED)

    mocks.me = { effectiveNwcString: PRIMARY, nwcString: PRIMARY }
    rerender()
    const tx = payment()
    emit(tx)

    expect(mocks.connectedTo.at(-1)).toBe(PRIMARY)
    expect(result.current.nwcString).toBe(PRIMARY)
    expect(hasSeenNotification(nwcCacheKey(PRIMARY), tx)).toBe(true)
    expect(hasSeenNotification(nwcCacheKey(ROUTED), tx)).toBe(false)
  })

  it('reconnects right away when the device comes back online', () => {
    const view = render(<WalletNwcProvider>{null}</WalletNwcProvider>)

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(mocks.refetch).toHaveBeenCalledTimes(1)

    view.unmount()
    window.dispatchEvent(new Event('online'))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })
})

describe('WalletNwcProvider outside the wallet layout', () => {
  it('refuses to hand out the shared connection', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => renderHook(() => useWalletNwc())).toThrow(
      'useWalletNwc must be used inside <WalletNwcProvider>'
    )
    consoleError.mockRestore()
  })

  it('reports no connection to screens that can live without one', () => {
    const { result } = renderHook(() => useWalletNwcOptional())

    expect(result.current).toBeNull()
  })
})

describe('WalletNwcProvider payments', () => {
  it('shows the payment notice, tells every listening screen and remembers the payment', () => {
    const home = vi.fn()
    const receive = vi.fn()
    render(
      <WalletNwcProvider>
        <Listener onPayment={home} />
        <Listener onPayment={receive} />
      </WalletNwcProvider>
    )
    const tx = payment()

    emit(tx)

    expect(home).toHaveBeenCalledExactlyOnceWith(tx)
    expect(receive).toHaveBeenCalledExactlyOnceWith(tx)
    expect(screen.getByRole('status')).toHaveTextContent(
      `Received+${(2100).toLocaleString()}`
    )
    expect(hasSeenNotification(nwcCacheKey(ROUTED), tx)).toBe(true)
  })

  it('still delivers a replayed payment to the screens but does not announce it twice', () => {
    vi.useFakeTimers()
    const onPayment = vi.fn()
    render(
      <WalletNwcProvider>
        <Listener onPayment={onPayment} />
      </WalletNwcProvider>
    )

    emit(payment())
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(screen.queryByRole('status')).toBeNull()
    emit(payment())

    expect(onPayment).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('stops telling a screen that was left', () => {
    const onPayment = vi.fn()
    const view = render(
      <WalletNwcProvider>
        <Listener onPayment={onPayment} />
      </WalletNwcProvider>
    )

    view.rerender(<WalletNwcProvider>{null}</WalletNwcProvider>)
    emit(payment())

    expect(onPayment).not.toHaveBeenCalled()
  })

  it('calls the latest callback of a screen that re-rendered', () => {
    const first = vi.fn()
    const latest = vi.fn()
    const view = render(
      <WalletNwcProvider>
        <Listener onPayment={first} />
      </WalletNwcProvider>
    )

    view.rerender(
      <WalletNwcProvider>
        <Listener onPayment={latest} />
      </WalletNwcProvider>
    )
    emit(payment())

    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledTimes(1)
  })

  it('announces nothing for a user without a wallet', () => {
    mocks.me = { effectiveNwcString: null, nwcString: '' }
    const onPayment = vi.fn()
    render(
      <WalletNwcProvider>
        <Listener onPayment={onPayment} />
      </WalletNwcProvider>
    )

    emit(payment())

    expect(screen.queryByRole('status')).toBeNull()
    expect(onPayment).toHaveBeenCalledTimes(1)
  })
})

describe('WalletNwcProvider local test payments', () => {
  function renderWithQuery(query: string) {
    window.history.replaceState({}, '', `/wallet${query}`)
    const onPayment = vi.fn()
    render(
      <WalletNwcProvider>
        <Listener onPayment={onPayment} />
      </WalletNwcProvider>
    )
    return onPayment
  }

  it.each([
    ['incoming', 2100],
    ['outgoing', 800]
  ] as const)(
    'plays one %s test payment for ?devPayment in development',
    (kind, amountSats) => {
      vi.useFakeTimers()
      vi.stubEnv('NODE_ENV', 'development')
      const onPayment = renderWithQuery(`?devPayment=${kind}`)

      act(() => {
        vi.advanceTimersByTime(700)
      })
      act(() => {
        vi.advanceTimersByTime(5000)
      })

      expect(onPayment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: kind, amountSats })
      )
    }
  )

  it('never plays a test payment outside development', () => {
    vi.useFakeTimers()
    const onPayment = renderWithQuery('?devPayment=incoming')

    act(() => {
      vi.advanceTimersByTime(5000)
    })

    expect(onPayment).not.toHaveBeenCalled()
  })

  it('ignores an unknown ?devPayment value', () => {
    vi.useFakeTimers()
    vi.stubEnv('NODE_ENV', 'development')
    const onPayment = renderWithQuery('?devPayment=refund')

    act(() => {
      vi.advanceTimersByTime(5000)
    })

    expect(onPayment).not.toHaveBeenCalled()
  })
})
