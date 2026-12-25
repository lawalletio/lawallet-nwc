import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { deadlineOnArrival, useExpired } from '@/lib/client/hooks/use-expired'

beforeEach(() => {
  vi.useFakeTimers({ now: 0 })
})
afterEach(() => {
  vi.useRealTimers()
})

it('notices the deadline also when its timer ends early', async () => {
  const { result } = renderHook(() => useExpired(1000))
  await act(() => vi.advanceTimersByTimeAsync(999))
  expect(result.current).toBe(false)

  // The clock is one millisecond behind the timer.
  vi.setSystemTime(998)
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toBe(false)
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(result.current).toBe(true)
})

it('notices within a minute a deadline that passed while asleep', async () => {
  const { result } = renderHook(() => useExpired(3600_000))
  vi.setSystemTime(7200_000)
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(result.current).toBe(true)
})

it('looks at the clock when the page is seen again', () => {
  const { result, unmount } = renderHook(() => useExpired(3600_000))
  vi.setSystemTime(7200_000)
  expect(result.current).toBe(false)
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  expect(result.current).toBe(true)
  const removed = vi.spyOn(document, 'removeEventListener')
  unmount()
  expect(removed).toHaveBeenCalledWith('visibilitychange', expect.anything())
})

it.each([null, '2030-01-01T00:00:00Z'])(
  'never ends without a deadline (%s)',
  expiresAt => {
    const none = deadlineOnArrival({ createdAt: '', expiresAt })
    expect(none).toBeNull()
    expect(renderHook(() => useExpired(none)).result.current).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  }
)
