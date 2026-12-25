import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  CURRENCY_CATALOG,
  __resetCurrenciesCacheForTests,
  clearCurrencyPreferences,
  currenciesActions,
  hydrateCurrencyPrefs,
  isCurrencyPrefsDirty,
  readCurrencyPrefs,
  setCurrencyPrefsPersister,
  useActiveCurrencies,
  useSelectedCurrencyCode,
  type CurrencyPrefs
} from '@/lib/client/currencies-store'
import { CURRENCY_CODES } from '@lawallet-nwc/shared/src/currencies'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-active-currencies'
const DEFAULTS = { active: ['SAT', 'USD', 'ARS'], selected: 'SAT' }

beforeEach(() => {
  window.localStorage.clear()
  __resetCurrenciesCacheForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('currency catalog', () => {
  it('has a name for every supported code and locks only sats', () => {
    expect(CURRENCY_CATALOG.map(c => c.code)).toEqual([...CURRENCY_CODES])
    expect(CURRENCY_CATALOG.every(c => c.name.length > 0)).toBe(true)
    expect(CURRENCY_CATALOG.filter(c => c.locked).map(c => c.code)).toEqual([
      'SAT'
    ])
  })
})

describe('stored currency preferences', () => {
  it.each([
    ['broken JSON', '{"active":['],
    ['a number', '5'],
    ['null', 'null'],
    ['a list with a non-text entry', '["USD", 7]'],
    ['an object without a selection', '{"active":["USD"]}'],
    ['an object whose list is not a list', '{"active":"USD","selected":"USD"}'],
    [
      'an object with a non-text code',
      '{"active":["USD",null],"selected":"USD"}'
    ]
  ])('falls back to the defaults for %s', (_label, raw) => {
    window.localStorage.setItem(KEY, raw)

    expect(readCurrencyPrefs()).toEqual(DEFAULTS)
  })

  it('puts sats back first and drops unknown codes from stored data', () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ active: ['EUR', 'DOGE', 'EUR'], selected: 'EUR' })
    )

    expect(readCurrencyPrefs()).toEqual({
      active: ['SAT', 'EUR'],
      selected: 'EUR'
    })
  })

  it('selects sats when the stored selection is not an active currency', () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ active: ['SAT', 'EUR'], selected: 'JPY' })
    )

    expect(readCurrencyPrefs().selected).toBe('SAT')
  })

  it('follows a change made in another tab and ignores unrelated keys', () => {
    const { result } = renderHook(() => useSelectedCurrencyCode())
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ active: ['SAT', 'EUR'], selected: 'EUR' })
    )

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }))
    })
    expect(result.current).toBe('SAT')

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })
    expect(result.current).toBe('EUR')
  })

  it('keeps an edit in memory when storage is full', () => {
    blockStorage('localStorage', ['setItem'])
    const { result } = renderHook(() => useActiveCurrencies())

    act(() => currenciesActions.add('EUR'))

    expect(result.current.map(c => c.code)).toEqual([
      'SAT',
      'USD',
      'ARS',
      'EUR'
    ])
  })
})

describe('currenciesActions', () => {
  it('never removes sats, the unit every balance is held in', () => {
    currenciesActions.remove('SAT')
    currenciesActions.reorder(['USD'])

    expect(readCurrencyPrefs().active).toEqual(['SAT', 'USD'])
  })

  it('ignores unknown codes and repeated adds', () => {
    const persist = vi.fn()
    setCurrencyPrefsPersister(persist)

    currenciesActions.add('DOGE')
    currenciesActions.add('USD')

    expect(readCurrencyPrefs()).toEqual(DEFAULTS)
    expect(persist).not.toHaveBeenCalled()
  })

  it('reorders the list, ignoring duplicates and unknown codes', () => {
    currenciesActions.reorder(['ARS', 'ARS', 'DOGE', 'USD'])

    expect(readCurrencyPrefs().active).toEqual(['SAT', 'ARS', 'USD'])
  })

  it('does not save again when the selected currency is selected again', () => {
    const persist = vi.fn()
    currenciesActions.select('USD')
    setCurrencyPrefsPersister(persist)

    currenciesActions.select('USD')

    expect(persist).not.toHaveBeenCalled()
  })
})

describe('account sync', () => {
  it('marks local edits as unsaved until the server record is applied', () => {
    expect(isCurrencyPrefsDirty()).toBe(false)

    currenciesActions.add('EUR')
    expect(isCurrencyPrefsDirty()).toBe(true)

    hydrateCurrencyPrefs({ active: ['SAT', 'BTC'], selected: 'BTC' })
    expect(isCurrencyPrefsDirty()).toBe(false)
    expect(readCurrencyPrefs()).toEqual({
      active: ['SAT', 'BTC'],
      selected: 'BTC'
    })
  })

  it.each([
    ['nothing', null],
    ['a record without a list', { selected: 'USD' }],
    ['a record without a selection', { active: ['USD'] }]
  ])('ignores a server record that is %s', (_label, record) => {
    currenciesActions.add('EUR')

    hydrateCurrencyPrefs(record as unknown as CurrencyPrefs)

    expect(readCurrencyPrefs().active).toEqual(['SAT', 'USD', 'ARS', 'EUR'])
    expect(isCurrencyPrefsDirty()).toBe(true)
  })

  it('on logout restores the defaults at once and stops saving to the previous account', () => {
    const persist = vi.fn()
    setCurrencyPrefsPersister(persist)
    currenciesActions.add('EUR')
    currenciesActions.select('EUR')
    persist.mockClear()
    const { result } = renderHook(() => useSelectedCurrencyCode())
    expect(result.current).toBe('EUR')

    act(() => clearCurrencyPreferences())

    expect(result.current).toBe('SAT')
    expect(window.localStorage.getItem(KEY)).toBeNull()
    expect(isCurrencyPrefsDirty()).toBe(false)

    currenciesActions.add('BTC')
    expect(persist).not.toHaveBeenCalled()
  })

  it('still restores the defaults on logout when storage cannot be written', () => {
    currenciesActions.add('EUR')
    blockStorage('localStorage', ['removeItem'])

    clearCurrencyPreferences()

    expect(readCurrencyPrefs()).toEqual(DEFAULTS)
  })
})
