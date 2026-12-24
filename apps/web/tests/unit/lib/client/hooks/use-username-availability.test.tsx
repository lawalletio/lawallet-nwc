import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useUsernameAvailability } from '@/lib/client/hooks/use-username-availability'

/** One pending `fetch` per name, settled by hand. */
const pending = new Map<string, (res: Response) => void>()

beforeEach(() => {
  vi.useFakeTimers()
  pending.clear()
  vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
    const name = new URL(String(input), 'http://x').searchParams.get(
      'username'
    )!
    return new Promise<Response>(resolve => pending.set(name, resolve))
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function answer(name: string, body: unknown, status = 200) {
  await act(async () => {
    pending.get(name)!(Response.json(body, { status }))
    await vi.advanceTimersByTimeAsync(0)
  })
}

async function debounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300)
  })
}

describe('useUsernameAvailability', () => {
  it('asks once the typing pauses and reports the answer', async () => {
    const { result } = renderHook(() => useUsernameAvailability('ana'))
    expect(result.current).toEqual({ available: null, checking: true })
    expect(fetch).not.toHaveBeenCalled()

    await debounce()
    await answer('ana', { available: true })

    expect(result.current).toEqual({ available: true, checking: false })
  })

  it('drops a late answer for a name that is no longer the one typed', async () => {
    const { result, rerender } = renderHook(
      ({ name }) => useUsernameAvailability(name),
      { initialProps: { name: 'an' } }
    )
    await debounce()
    rerender({ name: 'ana' })
    await debounce()

    // "an" is taken and answers last; "ana" is free.
    await answer('ana', { available: true })
    await answer('an', { available: false })

    expect(result.current).toEqual({ available: true, checking: false })
  })

  it('treats an error response as unknown, not as taken', async () => {
    const { result } = renderHook(() => useUsernameAvailability('ana'))
    await debounce()
    await answer('ana', { error: 'Too many requests' }, 429)

    expect(result.current).toEqual({ available: null, checking: false })
  })

  it('stands by, and stops the spinner, when given no name', async () => {
    const { result, rerender } = renderHook(
      ({ name }) => useUsernameAvailability(name),
      { initialProps: { name: 'ana' } }
    )
    rerender({ name: '' })

    expect(result.current).toEqual({ available: null, checking: false })
    await debounce()
    expect(fetch).not.toHaveBeenCalled()
  })
})
