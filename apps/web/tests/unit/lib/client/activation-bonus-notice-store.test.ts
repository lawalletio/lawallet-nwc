import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dismissActivationBonus,
  readActivationBonus,
  rememberActivationBonus,
  rememberGrantedActivationBonus,
  resetActivationBonusForTests,
  serverActivationBonus,
  subscribeActivationBonus,
  takeActivationBonus
} from '@/lib/client/activation-bonus-notice'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet:activation-bonus-sats'

beforeEach(() => {
  sessionStorage.clear()
  resetActivationBonusForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('activation bonus notice store', () => {
  it('never renders a bonus on the server', () => {
    rememberActivationBonus(500)
    expect(serverActivationBonus()).toBeNull()
  })

  it('tells subscribers when a bonus is remembered and when it is dismissed', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeActivationBonus(listener)

    rememberActivationBonus(500)
    expect(listener).toHaveBeenCalledTimes(1)

    dismissActivationBonus()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(readActivationBonus()).toBeNull()
    expect(sessionStorage.getItem(KEY)).toBeNull()

    unsubscribe()
    rememberActivationBonus(500)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('does not notify for an amount it refuses to store', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeActivationBonus(listener)

    rememberActivationBonus(Number.NaN)
    rememberActivationBonus(0.4)

    expect(listener).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    unsubscribe()
  })

  it('survives a reload of the same tab by reading the stored amount', () => {
    rememberActivationBonus(2100.9)
    resetActivationBonusForTests()

    expect(sessionStorage.getItem(KEY)).toBe('2100')
    expect(readActivationBonus()).toBe(2100)
  })

  it.each(['abc', '-5', '0', '', 'Infinity', '{"sats":5}'])(
    'ignores the corrupted stored value %j',
    raw => {
      sessionStorage.setItem(KEY, raw)
      expect(readActivationBonus()).toBeNull()
    }
  )

  it('shows no bonus when sessionStorage cannot be read', () => {
    sessionStorage.setItem(KEY, '500')
    blockStorage('sessionStorage', ['getItem'])

    expect(readActivationBonus()).toBeNull()
  })

  it('shows the note once and then drops it when sessionStorage is blocked altogether', () => {
    blockStorage('sessionStorage', ['getItem', 'setItem', 'removeItem'])
    rememberActivationBonus(500)

    expect(takeActivationBonus()).toBe(500)
    expect(readActivationBonus()).toBeNull()
  })

  it('reports the whole-sat amount it stored for a granted bonus', () => {
    expect(
      rememberGrantedActivationBonus({
        sats: { granted: true, amountSats: 99.9 }
      })
    ).toBe(99)
    expect(readActivationBonus()).toBe(99)
  })

  it.each([
    ['a missing amount', { sats: { granted: true } }],
    ['a negative amount', { sats: { granted: true, amountSats: -1 } }],
    ['an infinite amount', { sats: { granted: true, amountSats: Infinity } }],
    ['no response', null]
  ])('stores nothing for a granted bonus with %s', (_label, bonuses) => {
    expect(rememberGrantedActivationBonus(bonuses)).toBeNull()
    expect(readActivationBonus()).toBeNull()
  })
})
