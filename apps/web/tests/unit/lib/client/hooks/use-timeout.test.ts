import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('runs once, and only the last one started', () => {
  const [first, last] = [vi.fn(), vi.fn()]
  const { result } = renderHook(() => useTimeout())

  result.current(first, 100)
  result.current(last, 100)
  vi.advanceTimersByTime(500)

  expect(first).not.toHaveBeenCalled()
  expect(last).toHaveBeenCalledTimes(1)
})

it('runs nothing once the component is gone', () => {
  const run = vi.fn()
  const { result, unmount } = renderHook(() => useTimeout())

  result.current(run, 100)
  unmount()
  vi.advanceTimersByTime(500)

  expect(run).not.toHaveBeenCalled()
})

it('starts nothing after the component is gone, when an `await` ends late', () => {
  const run = vi.fn()
  const { result, unmount } = renderHook(() => useTimeout())

  unmount()
  result.current(run, 100)
  vi.advanceTimersByTime(500)

  expect(run).not.toHaveBeenCalled()
})

it('works under Strict Mode, which mounts twice', () => {
  const run = vi.fn()
  const { result } = renderHook(() => useTimeout(), { reactStrictMode: true })

  result.current(run, 100)
  vi.advanceTimersByTime(100)

  expect(run).toHaveBeenCalledTimes(1)
})
