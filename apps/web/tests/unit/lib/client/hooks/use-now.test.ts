import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useNow } from '@/lib/client/hooks/use-now'

afterEach(() => {
  vi.useRealTimers()
})

describe('useNow', () => {
  it('returns the time of the first render and keeps it across re-renders', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'))
    const { result, rerender } = renderHook(() => useNow())
    expect(result.current).toBe(Date.parse('2026-12-24T10:00:00.000Z'))

    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'))
    rerender()

    expect(result.current).toBe(Date.parse('2026-12-24T10:00:00.000Z'))
  })

  it('samples the clock again for a component mounted later', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'))
    const first = renderHook(() => useNow())

    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'))
    const second = renderHook(() => useNow())

    expect(second.result.current - first.result.current).toBe(86_400_000)
  })
})
