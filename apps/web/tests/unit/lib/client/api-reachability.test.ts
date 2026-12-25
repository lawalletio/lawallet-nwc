import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isApiReachable,
  reportApiReachable,
  subscribeApiReachability
} from '@/lib/client/api-reachability'

beforeEach(() => {
  reportApiReachable(true)
})

describe('api reachability', () => {
  it('notifies subscribers once per change, not once per request', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeApiReachability(listener)

    reportApiReachable(false)
    reportApiReachable(false)
    expect(isApiReachable()).toBe(false)
    expect(listener).toHaveBeenCalledOnce()

    reportApiReachable(true)
    reportApiReachable(true)
    expect(isApiReachable()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('stops notifying after unsubscribe', () => {
    const listener = vi.fn()
    subscribeApiReachability(listener)()

    reportApiReachable(false)

    expect(listener).not.toHaveBeenCalled()
  })

  it('goes unreachable at once on the browser offline event', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeApiReachability(listener)

    window.dispatchEvent(new Event('offline'))

    expect(isApiReachable()).toBe(false)
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
  })

  it('does not trust the browser online event: only an answered request restores it', () => {
    window.dispatchEvent(new Event('offline'))

    window.dispatchEvent(new Event('online'))
    expect(isApiReachable()).toBe(false)

    reportApiReachable(true)
    expect(isApiReachable()).toBe(true)
  })
})
