import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  clearSwapRecipients,
  swapRecipients,
  useSwapRecipients
} from '@/lib/client/swap-recipients-store'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-swap-recipients'

const account = (cvu: string) => ({
  cvu,
  alias: null,
  bank: 'Brubank',
  icon: null,
  owners: [{ type: 'F' as const, cuit: '27000000001', name: 'Ana' }]
})

/** What another tab would do: change storage, then the browser tells us. */
function otherTabWrites(raw: string | null, key = KEY) {
  if (raw === null) window.localStorage.removeItem(KEY)
  else window.localStorage.setItem(KEY, raw)
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key }))
  })
}

beforeEach(() => {
  clearSwapRecipients()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useSwapRecipients', () => {
  it('lists remembered accounts newest first and updates live', () => {
    const { result } = renderHook(() => useSwapRecipients())
    expect(result.current).toEqual([])

    act(() => swapRecipients.remember(account('one')))
    act(() => swapRecipients.remember(account('two')))

    expect(result.current.map(r => r.cvu)).toEqual(['two', 'one'])
    expect(result.current[0].usedAt).toBeGreaterThan(0)
  })

  it('shows accounts saved from another tab', () => {
    const { result } = renderHook(() => useSwapRecipients())

    otherTabWrites(JSON.stringify([{ ...account('other-tab'), usedAt: 5 }]))

    expect(result.current.map(r => r.cvu)).toEqual(['other-tab'])
  })

  it('empties the list when another tab logs out', () => {
    const { result } = renderHook(() => useSwapRecipients())
    act(() => swapRecipients.remember(account('one')))

    otherTabWrites(null)

    expect(result.current).toEqual([])
  })

  it('ignores storage changes of other keys', () => {
    const { result } = renderHook(() => useSwapRecipients())
    act(() => swapRecipients.remember(account('one')))

    otherTabWrites('[]', 'some-other-key')

    expect(result.current.map(r => r.cvu)).toEqual(['one'])
  })

  it.each([
    ['broken JSON', '[{"cvu":'],
    ['an object instead of a list', '{"cvu":"x"}'],
    ['a bare string', '"cvu"'],
    ['null', 'null']
  ])('reads %s as an empty list instead of crashing', (_label, raw) => {
    const { result } = renderHook(() => useSwapRecipients())

    otherTabWrites(raw)

    expect(result.current).toEqual([])
  })

  it('drops stored entries that have no account number', () => {
    const { result } = renderHook(() => useSwapRecipients())

    otherTabWrites(
      JSON.stringify([null, { bank: 'x' }, { ...account('ok'), usedAt: 1 }, 7])
    )

    expect(result.current.map(r => r.cvu)).toEqual(['ok'])
  })

  it('keeps working from memory when storage is full', () => {
    blockStorage('localStorage', ['setItem'])
    const { result } = renderHook(() => useSwapRecipients())

    act(() => swapRecipients.remember(account('one')))
    act(() => swapRecipients.remember(account('two')))
    act(() => swapRecipients.forget('one'))

    expect(result.current.map(r => r.cvu)).toEqual(['two'])
  })

  it('still forgets everything on logout when storage cannot be written', () => {
    const { result } = renderHook(() => useSwapRecipients())
    act(() => swapRecipients.remember(account('one')))
    blockStorage('localStorage', ['removeItem'])

    act(() => clearSwapRecipients())

    expect(result.current).toEqual([])
  })

  it('stops listening once unmounted', () => {
    const { result, unmount } = renderHook(() => useSwapRecipients())
    unmount()

    act(() => swapRecipients.remember(account('late')))

    expect(result.current).toEqual([])
  })
})
