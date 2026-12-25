import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  getBalance,
  subscribeNotifications,
  close,
  toastError,
  toastSuccess,
  built
} = vi.hoisted(() => ({
  getBalance: vi.fn(),
  subscribeNotifications: vi.fn(),
  close: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  built: [] as string[]
}))

vi.mock('@getalby/sdk', () => ({
  NWCClient: class {
    constructor(opts: { nostrWalletConnectUrl: string }) {
      if (opts.nostrWalletConnectUrl.includes('malformed')) {
        throw new Error('Invalid wallet connect url')
      }
      built.push(opts.nostrWalletConnectUrl)
    }
    getBalance = getBalance
    close = close
    subscribeNotifications = subscribeNotifications
  }
}))

vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: toastError }
}))

const { upsertMany } = vi.hoisted(() => ({ upsertMany: vi.fn() }))
vi.mock('@/lib/client/cache/activity-cache', () => ({ upsertMany }))

import { useNwcBalance } from '@/lib/client/use-nwc-balance'
import { nwcCacheKey } from '@/lib/client/cache/key'
import { readBalance, writeBalance } from '@/lib/client/cache/balance-cache'

const WALLET_A = 'nostr+walletconnect://aaaa?relay=wss://r.example&secret=1'
const WALLET_B = 'nostr+walletconnect://bbbb?relay=wss://r.example&secret=2'

type Props = {
  nwc: string | null
  announceStatus?: boolean
  onTransaction?: (tx: unknown) => void
}

function mount(initialProps: Props) {
  return renderHook(
    (props: Props) =>
      useNwcBalance(props.nwc, {
        pollMs: 30_000,
        announceStatus: props.announceStatus,
        onTransaction: props.onTransaction
      }),
    { initialProps }
  )
}

/** Lets the SDK import, the first balance request and the subscription settle. */
async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let notify: ((n: unknown) => void) | null = null
const unsubscribe = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  built.length = 0
  notify = null
  for (const mock of [
    getBalance,
    subscribeNotifications,
    close,
    toastError,
    toastSuccess,
    upsertMany,
    unsubscribe
  ]) {
    mock.mockReset()
  }
  getBalance.mockResolvedValue({ balance: 5_000_999 })
  subscribeNotifications.mockImplementation(
    async (cb: (n: unknown) => void) => {
      notify = cb
      return unsubscribe
    }
  )
})

afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: false
  })
})

describe('useNwcBalance without a wallet', () => {
  it('is idle and opens no connection', async () => {
    const { result } = mount({ nwc: null })
    await settle()

    expect(result.current).toMatchObject({
      sats: null,
      status: 'idle',
      loading: false,
      fromCache: false,
      error: null
    })
    expect(built).toEqual([])
  })
})

describe('useNwcBalance first load', () => {
  it('reports the wallet balance in whole sats and remembers it for the next reload', async () => {
    const { result } = mount({ nwc: WALLET_A })
    expect(result.current.status).toBe('connecting')

    await settle()

    expect(result.current).toMatchObject({
      sats: 5000,
      status: 'connected',
      loading: false,
      fromCache: false,
      error: null
    })
    expect(readBalance(nwcCacheKey(WALLET_A))?.sats).toBe(5000)
  })

  it('paints the last-seen balance at once, flagged as cached, until the wallet answers', async () => {
    writeBalance(nwcCacheKey(WALLET_A), 4200)
    const pending = deferred<{ balance: number }>()
    getBalance.mockReturnValue(pending.promise)

    const { result } = mount({ nwc: WALLET_A })
    await settle()
    expect(result.current).toMatchObject({ sats: 4200, fromCache: true })

    pending.resolve({ balance: 9_000_000 })
    await settle()
    expect(result.current).toMatchObject({ sats: 9000, fromCache: false })
  })

  it('keeps showing the cached balance, marked disconnected, when the wallet cannot be reached', async () => {
    writeBalance(nwcCacheKey(WALLET_A), 4200)
    getBalance.mockRejectedValue(new Error('failed to connect to any relay'))

    const { result } = mount({ nwc: WALLET_A })
    await settle()

    expect(result.current).toMatchObject({
      sats: 4200,
      fromCache: true,
      status: 'disconnected',
      loading: false
    })
    expect(result.current.error?.message).toBe('failed to connect to any relay')
    // A failed read never overwrites the last good balance.
    expect(readBalance(nwcCacheKey(WALLET_A))?.sats).toBe(4200)
  })

  it('reports a malformed connection string as an error instead of loading forever', async () => {
    const { result } = mount({ nwc: 'nostr+walletconnect://malformed' })
    await settle()

    expect(result.current.error?.message).toBe('Invalid wallet connect url')
    expect(result.current.loading).toBe(false)
    expect(result.current.sats).toBeNull()
  })

  it('wraps a non-Error rejection so the screen always has a message', async () => {
    getBalance.mockRejectedValue('relay closed')

    const { result } = mount({ nwc: WALLET_A })
    await settle()

    expect(result.current.error).toBeInstanceOf(Error)
    expect(result.current.error?.message).toBe('relay closed')
  })
})

describe('useNwcBalance connection toasts', () => {
  it('stays silent on a disconnect unless the screen asked for announcements', async () => {
    getBalance.mockRejectedValue(new Error('failed to connect to any relay'))

    const { result } = mount({ nwc: WALLET_A })
    await settle()

    expect(result.current.status).toBe('disconnected')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('says the relay timed out, once, however many polls keep failing', async () => {
    getBalance.mockRejectedValue(new Error('reply timeout: event 1'))

    mount({ nwc: WALLET_A, announceStatus: true })
    await settle()
    await settle(30_000)
    await settle(30_000)

    expect(getBalance.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      'Wallet relay timed out. Retrying in the background…'
    )
  })
})

describe('useNwcBalance wallet switch', () => {
  it('shows the new wallet cached balance, not the previous wallet balance', async () => {
    writeBalance(nwcCacheKey(WALLET_B), 77)
    const { result, rerender } = mount({ nwc: WALLET_A })
    await settle()
    expect(result.current.sats).toBe(5000)
    getBalance.mockReturnValue(new Promise(() => {}))

    rerender({ nwc: WALLET_B })
    await settle()

    expect(result.current).toMatchObject({ sats: 77, fromCache: true })
  })

  it('does not show the previous wallet balance for a wallet with no cached balance', async () => {
    const { result, rerender } = mount({ nwc: WALLET_A })
    await settle()
    expect(result.current.sats).toBe(5000)
    getBalance.mockRejectedValue(new Error('failed to connect to any relay'))

    rerender({ nwc: WALLET_B })
    await settle()

    expect(result.current.sats).toBeNull()
  })

  it('closes the previous wallet connection and its notification subscription', async () => {
    const { rerender } = mount({ nwc: WALLET_A })
    await settle()
    expect(close).not.toHaveBeenCalled()

    rerender({ nwc: WALLET_B })
    await settle()

    expect(built).toEqual([WALLET_A, WALLET_B])
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalled()
  })

  it('clears the balance when the wallet is removed', async () => {
    const { result, rerender } = mount({ nwc: WALLET_A })
    await settle()

    rerender({ nwc: null })
    await settle()

    expect(result.current).toMatchObject({
      sats: null,
      status: 'idle',
      fromCache: false,
      error: null
    })
  })

  it('ignores an answer from the previous wallet that arrives after the switch', async () => {
    const slowA = deferred<{ balance: number }>()
    getBalance.mockReturnValueOnce(slowA.promise)
    const { result, rerender } = mount({ nwc: WALLET_A })
    await settle()

    getBalance.mockResolvedValue({ balance: 1_000 })
    rerender({ nwc: WALLET_B })
    await settle()
    expect(result.current.sats).toBe(1)

    slowA.resolve({ balance: 999_000_000 })
    await settle()

    expect(result.current.sats).toBe(1)
    expect(readBalance(nwcCacheKey(WALLET_A))).toBeNull()
  })
})

describe('useNwcBalance polling', () => {
  it('refreshes in the background every poll interval without flashing the loading state', async () => {
    const { result } = mount({ nwc: WALLET_A })
    await settle()
    const pending = deferred<{ balance: number }>()
    getBalance.mockReturnValue(pending.promise)

    await settle(30_000)
    expect(getBalance).toHaveBeenCalledTimes(2)
    expect(result.current.loading).toBe(false)

    pending.resolve({ balance: 6_000_000 })
    await settle()
    expect(result.current.sats).toBe(6000)
  })

  it('skips polls while the tab is hidden and refreshes as soon as it is visible again', async () => {
    mount({ nwc: WALLET_A })
    await settle()
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true
    })

    await settle(90_000)
    expect(getBalance).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await settle()
    expect(getBalance).toHaveBeenCalledTimes(2)
  })

  it('shows the loading state again on a manual refetch', async () => {
    const { result } = mount({ nwc: WALLET_A })
    await settle()
    const pending = deferred<{ balance: number }>()
    getBalance.mockReturnValue(pending.promise)

    act(() => result.current.refetch())
    await settle()
    expect(result.current.loading).toBe(true)

    pending.resolve({ balance: 1_000_000 })
    await settle()
    expect(result.current).toMatchObject({ loading: false, sats: 1000 })
  })

  it('stops polling, unsubscribes and closes the connection on unmount', async () => {
    const { unmount } = mount({ nwc: WALLET_A })
    await settle()

    unmount()
    await settle(120_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()

    expect(getBalance).toHaveBeenCalledTimes(1)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalled()
  })
})

describe('useNwcBalance payment notifications', () => {
  const received = {
    notification_type: 'payment_received',
    notification: {
      type: 'incoming',
      amount: 21_999,
      fees_paid: 1_500,
      description: 'coffee',
      payment_hash: 'hash-1',
      settled_at: 1_700_000_000
    }
  }

  it('asks the wallet for payment notifications only', async () => {
    mount({ nwc: WALLET_A })
    await settle()

    expect(subscribeNotifications.mock.calls[0]?.[1]).toEqual([
      'payment_received',
      'payment_sent'
    ])
  })

  it('hands the payment to the screen in sats and epoch ms, refreshes the balance and caches the transaction for this wallet', async () => {
    const onTransaction = vi.fn()
    mount({ nwc: WALLET_A, onTransaction })
    await settle()

    act(() => notify!(received))
    await settle()

    const event = {
      type: 'incoming',
      amountSats: 21,
      feesPaidSats: 1,
      description: 'coffee',
      paymentHash: 'hash-1',
      settledAt: 1_700_000_000_000
    }
    expect(onTransaction).toHaveBeenCalledExactlyOnceWith(event)
    expect(getBalance).toHaveBeenCalledTimes(2)
    expect(upsertMany).toHaveBeenCalledExactlyOnceWith(nwcCacheKey(WALLET_A), [
      { ...event, preimage: null, createdAt: 1_700_000_000_000 }
    ])
  })

  it('treats a notification without fee, memo or settle time as an unsettled payment', async () => {
    const onTransaction = vi.fn()
    mount({ nwc: WALLET_A, onTransaction })
    await settle()

    act(() =>
      notify!({
        notification_type: 'payment_sent',
        notification: { type: 'outgoing', amount: 3000, payment_hash: 'hash-2' }
      })
    )
    await settle()

    expect(onTransaction).toHaveBeenCalledWith({
      type: 'outgoing',
      amountSats: 3,
      feesPaidSats: 0,
      description: '',
      paymentHash: 'hash-2',
      settledAt: null
    })
  })

  it('uses the newest callback without reopening the subscription', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = mount({ nwc: WALLET_A, onTransaction: first })
    await settle()

    rerender({ nwc: WALLET_A, onTransaction: second })
    act(() => notify!(received))
    await settle()

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
    expect(subscribeNotifications).toHaveBeenCalledOnce()
  })

  it('ignores a notification that arrives after the screen has unmounted', async () => {
    const onTransaction = vi.fn()
    const { unmount } = mount({ nwc: WALLET_A, onTransaction })
    await settle()
    const late = notify!

    unmount()
    late(received)
    await settle()

    expect(onTransaction).not.toHaveBeenCalled()
    expect(upsertMany).not.toHaveBeenCalled()
  })

  it('drops a subscription that is only granted once the screen has gone', async () => {
    const granted = deferred<() => void>()
    subscribeNotifications.mockReturnValue(granted.promise)
    const { unmount } = mount({ nwc: WALLET_A })
    await settle()
    unmount()
    expect(unsubscribe).not.toHaveBeenCalled()

    granted.resolve(unsubscribe)
    await settle()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('keeps the balance working by polling when the wallet has no notifications', async () => {
    subscribeNotifications.mockRejectedValue(new Error('NOT_IMPLEMENTED'))

    const { result } = mount({ nwc: WALLET_A })
    await settle()
    getBalance.mockResolvedValue({ balance: 7_000_000 })
    await settle(30_000)

    expect(result.current).toMatchObject({ sats: 7000, status: 'connected' })
  })

  it('resubscribes after a failed poll recovers, since the relay socket was probably lost', async () => {
    mount({ nwc: WALLET_A })
    await settle()
    expect(subscribeNotifications).toHaveBeenCalledTimes(1)

    getBalance.mockRejectedValueOnce(
      new Error('failed to connect to any relay')
    )
    await settle(30_000)
    await settle(30_000)

    expect(subscribeNotifications).toHaveBeenCalledTimes(2)
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
})
