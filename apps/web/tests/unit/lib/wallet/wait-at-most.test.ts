import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TIMED_OUT,
  waitAtMost,
  withTimeout
} from '@/lib/wallet/payment-outcome'

const never = () => new Promise<string>(() => {})

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('waitAtMost', () => {
  it('resolves with the value when the operation settles in time', async () => {
    await expect(waitAtMost(Promise.resolve('done'), 1000)).resolves.toBe(
      'done'
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resolves with TIMED_OUT once the wait is over', async () => {
    const waiting = waitAtMost(never(), 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(waiting).resolves.toBe(TIMED_OUT)
  })
})

describe('withTimeout', () => {
  it('resolves with the value when the operation settles in time', async () => {
    await expect(
      withTimeout(Promise.resolve('done'), 1000, 'too slow')
    ).resolves.toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects with the given message once the wait is over', async () => {
    const waiting = withTimeout(never(), 1000, 'too slow')
    const outcome = expect(waiting).rejects.toThrow('too slow')
    await vi.advanceTimersByTimeAsync(1000)
    await outcome
  })

  it("passes the operation's own failure through", async () => {
    await expect(
      withTimeout(Promise.reject(new Error('boom')), 1000, 'too slow')
    ).rejects.toThrow('boom')
    expect(vi.getTimerCount()).toBe(0)
  })
})
