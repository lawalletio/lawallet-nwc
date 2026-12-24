import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The history is read over the wallet's relay, not over HTTP, so the relay
// client is the boundary here.
vi.mock('@/lib/client/nwc', () => ({ listTransactions: vi.fn() }))

import { listTransactions, type NwcTransaction } from '@/lib/client/nwc'
import { useNwcTransactions } from '@/lib/client/hooks/use-nwc-transactions'

const list = vi.mocked(listTransactions)
const NWC = 'nostr+walletconnect://wallet-a'
const tx = (paymentHash: string) => ({ paymentHash }) as NwcTransaction

beforeEach(() => {
  list.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useNwcTransactions', () => {
  it('stays idle and asks the wallet nothing while the connection string is unknown', () => {
    const { result } = renderHook(() => useNwcTransactions(null))

    expect(result.current).toMatchObject({
      data: null,
      loading: false,
      error: null
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('exposes the transactions of the wallet, asking for the given limit', async () => {
    list.mockResolvedValue([tx('a'), tx('b')])

    const { result } = renderHook(() => useNwcTransactions(NWC, 50, 0))

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual([tx('a'), tx('b')]))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(list).toHaveBeenCalledExactlyOnceWith(NWC, { limit: 50 })
  })

  it('asks for the 100 most recent transactions by default', async () => {
    list.mockResolvedValue([])

    renderHook(() => useNwcTransactions(NWC, undefined, 0))

    await waitFor(() => expect(list).toHaveBeenCalledWith(NWC, { limit: 100 }))
  })

  it('exposes the wallet error and no transactions when the load fails', async () => {
    list.mockRejectedValue(new Error('Wallet did not answer'))

    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 0))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error?.message).toBe('Wallet did not answer')
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('reports a generic error when the wallet rejects with a non-error value', async () => {
    list.mockRejectedValue('relay closed')

    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 0))

    await waitFor(() =>
      expect(result.current.error?.message).toBe('Failed to load transactions')
    )
  })

  it('drops the loaded transactions when a manual refetch fails, so no stale list shows next to the error', async () => {
    list.mockResolvedValueOnce([tx('a')])
    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 0))
    await waitFor(() => expect(result.current.data).toEqual([tx('a')]))

    list.mockRejectedValueOnce(new Error('Wallet did not answer'))
    await act(() => result.current.refetch())

    expect(result.current.data).toBeNull()
    expect(result.current.error?.message).toBe('Wallet did not answer')
  })

  it('replaces the list and clears the error when a manual refetch succeeds', async () => {
    list.mockRejectedValueOnce(new Error('Wallet did not answer'))
    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 0))
    await waitFor(() => expect(result.current.error).not.toBeNull())

    list.mockResolvedValueOnce([tx('b')])
    await act(() => result.current.refetch())

    expect(result.current).toMatchObject({ data: [tx('b')], error: null })
  })

  it('picks up new transactions on the background poll without flashing the loading state', async () => {
    vi.useFakeTimers()
    list.mockResolvedValueOnce([tx('a')])
    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 1000))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(result.current.data).toEqual([tx('a')])

    let answer: (txs: NwcTransaction[]) => void = () => {}
    list.mockReturnValueOnce(new Promise(resolve => (answer = resolve)))
    await act(() => vi.advanceTimersByTimeAsync(1000))

    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current.loading).toBe(false)
    await act(async () => answer([tx('b'), tx('a')]))
    expect(result.current.data).toEqual([tx('b'), tx('a')])
  })

  it('keeps the last known transactions, with no error, when a background poll fails', async () => {
    vi.useFakeTimers()
    list.mockResolvedValueOnce([tx('a')])
    const { result } = renderHook(() => useNwcTransactions(NWC, 100, 1000))
    await act(() => vi.advanceTimersByTimeAsync(0))

    list.mockRejectedValueOnce(new Error('relay timeout'))
    await act(() => vi.advanceTimersByTimeAsync(1000))

    expect(list).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({
      data: [tx('a')],
      loading: false,
      error: null
    })
  })

  it('does not poll when the interval is 0', async () => {
    vi.useFakeTimers()
    list.mockResolvedValue([])
    renderHook(() => useNwcTransactions(NWC, 100, 0))
    await act(() => vi.advanceTimersByTimeAsync(0))

    await act(() => vi.advanceTimersByTimeAsync(60_000))

    expect(list).toHaveBeenCalledTimes(1)
  })

  it("never shows the previous wallet's late answer after the connection string changes", async () => {
    let answerA: (txs: NwcTransaction[]) => void = () => {}
    list.mockImplementation(nwc =>
      nwc === NWC
        ? new Promise(resolve => (answerA = resolve))
        : Promise.resolve([tx('from-b')])
    )
    const { result, rerender } = renderHook(
      ({ nwc }: { nwc: string }) => useNwcTransactions(nwc, 100, 0),
      { initialProps: { nwc: NWC } }
    )

    rerender({ nwc: 'nostr+walletconnect://wallet-b' })
    await waitFor(() => expect(result.current.data).toEqual([tx('from-b')]))
    await act(async () => answerA([tx('from-a')]))

    expect(result.current.data).toEqual([tx('from-b')])
  })

  it('clears the transactions when the connection string goes away', async () => {
    list.mockResolvedValue([tx('a')])
    const { result, rerender } = renderHook(
      ({ nwc }: { nwc: string | null }) => useNwcTransactions(nwc, 100, 0),
      { initialProps: { nwc: NWC as string | null } }
    )
    await waitFor(() => expect(result.current.data).toEqual([tx('a')]))

    rerender({ nwc: null })

    expect(result.current).toMatchObject({
      data: null,
      loading: false,
      error: null
    })
  })
})
