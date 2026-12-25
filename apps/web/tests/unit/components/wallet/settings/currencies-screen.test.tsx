import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const back = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back }),
  usePathname: () => '/wallet/settings/currencies'
}))

import { CurrenciesScreen } from '@/components/wallet/settings/currencies-screen'
import {
  __resetCurrenciesCacheForTests,
  readCurrencyPrefs
} from '@/lib/client/currencies-store'

const STORAGE_KEY = 'lawallet-active-currencies'

/** The removable active currencies, top to bottom, by the name on their button. */
const activeNames = () =>
  screen
    .getAllByRole('button', { name: /^Remove / })
    .map(button => button.getAttribute('aria-label')?.replace('Remove ', ''))

const availableNames = () =>
  screen
    .queryAllByRole('button', { name: /^Add / })
    .map(button => button.getAttribute('aria-label')?.replace('Add ', ''))

const search = () => screen.getByPlaceholderText('Search currency...')
const grip = (name: string) =>
  screen.getByRole('button', { name: `Reorder ${name}` })

/** happy-dom has no layout: the test says which element sits under the pointer. */
function pointerOver(element: Element | null) {
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => element
  })
}

beforeEach(() => {
  back.mockReset()
  window.localStorage.clear()
  __resetCurrenciesCacheForTests()
})

afterEach(() => {
  Reflect.deleteProperty(document, 'elementFromPoint')
})

describe('CurrenciesScreen — the two lists', () => {
  it('starts with sats, dollars and pesos active, named in the wallet language', () => {
    render(<CurrenciesScreen />)

    expect(
      screen.getByRole('heading', { name: 'Currency' })
    ).toBeInTheDocument()
    expect(screen.getByText('Satoshi')).toBeInTheDocument()
    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
    expect(availableNames()).toEqual(
      expect.arrayContaining(['Bitcoin', 'Euro', 'British Pound'])
    )
    expect(availableNames()).not.toContain('US Dollar')
    expect(availableNames()).not.toContain('Satoshi')
  })

  it('keeps sats in place: it can be neither removed nor moved', () => {
    render(<CurrenciesScreen />)

    expect(screen.getByLabelText('Always active')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove Satoshi' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reorder Satoshi' })).toBeNull()
  })

  it('adds a reference currency to the end of the active list and remembers it', async () => {
    render(<CurrenciesScreen />)

    await userEvent.click(screen.getByRole('button', { name: 'Add Euro' }))

    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso', 'Euro'])
    expect(availableNames()).not.toContain('Euro')
    expect(
      JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}').active
    ).toEqual(['SAT', 'USD', 'ARS', 'EUR'])
  })

  it('removes an active currency and offers it again', async () => {
    render(<CurrenciesScreen />)

    await userEvent.click(
      screen.getByRole('button', { name: 'Remove US Dollar' })
    )

    expect(activeNames()).toEqual(['Argentine Peso'])
    expect(availableNames()).toContain('US Dollar')
    expect(readCurrencyPrefs().active).toEqual(['SAT', 'ARS'])
  })

  it('goes back to the previous screen', async () => {
    render(<CurrenciesScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(back).toHaveBeenCalledTimes(1)
  })
})

describe('CurrenciesScreen — search', () => {
  it('narrows the available list by name, leaving the active one whole', async () => {
    render(<CurrenciesScreen />)

    await userEvent.type(search(), 'peso')

    expect(availableNames()).toEqual([
      'Chilean Peso',
      'Colombian Peso',
      'Mexican Peso',
      'Uruguayan Peso'
    ])
    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
  })

  it('finds a currency by its code, whatever the case', async () => {
    render(<CurrenciesScreen />)
    await userEvent.type(search(), '  gBp ')
    expect(availableNames()).toEqual(['British Pound'])
  })

  it('still finds a currency by its Spanish catalog name', async () => {
    render(<CurrenciesScreen />)
    await userEvent.type(search(), 'libra')
    expect(availableNames()).toEqual(['British Pound'])
  })

  it('says so when nothing matches', async () => {
    render(<CurrenciesScreen />)

    await userEvent.type(search(), 'doubloon')

    expect(screen.getByText('No matching currency.')).toBeInTheDocument()
    expect(availableNames()).toEqual([])
    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
  })

  it('does not offer an active currency even when the search matches it', async () => {
    render(<CurrenciesScreen />)
    await userEvent.type(search(), 'usd')
    expect(screen.getByText('No matching currency.')).toBeInTheDocument()
  })
})

describe('CurrenciesScreen — reordering by drag', () => {
  it('moves a currency to where it was dropped and remembers the order', () => {
    render(<CurrenciesScreen />)
    const usd = grip('US Dollar')

    fireEvent.pointerDown(usd, { pointerId: 1, clientY: 100 })
    pointerOver(screen.getByRole('button', { name: 'Remove Argentine Peso' }))
    fireEvent.pointerMove(usd, { pointerId: 1, clientY: 170 })
    fireEvent.pointerUp(usd, { pointerId: 1 })

    expect(activeNames()).toEqual(['Argentine Peso', 'US Dollar'])
    expect(readCurrencyPrefs().active).toEqual(['SAT', 'ARS', 'USD'])
  })

  it('moves a currency up as well as down', async () => {
    render(<CurrenciesScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Add Euro' }))
    const eur = grip('Euro')

    fireEvent.pointerDown(eur, { pointerId: 1, clientY: 200 })
    pointerOver(screen.getByRole('button', { name: 'Remove US Dollar' }))
    fireEvent.pointerMove(eur, { pointerId: 1, clientY: 80 })
    fireEvent.pointerUp(eur, { pointerId: 1 })

    expect(activeNames()).toEqual(['Euro', 'US Dollar', 'Argentine Peso'])
  })

  it('shows a floating copy of the row only while it is being dragged', () => {
    render(<CurrenciesScreen />)
    const usd = grip('US Dollar')
    expect(screen.getAllByText('US Dollar')).toHaveLength(1)

    fireEvent.pointerDown(usd, { pointerId: 1, clientY: 100 })
    expect(screen.getAllByText('US Dollar')).toHaveLength(2)

    fireEvent.pointerUp(usd, { pointerId: 1 })
    expect(screen.getAllByText('US Dollar')).toHaveLength(1)
  })

  it('never lets a currency be dropped above sats', () => {
    render(<CurrenciesScreen />)
    const ars = grip('Argentine Peso')

    fireEvent.pointerDown(ars, { pointerId: 1, clientY: 170 })
    pointerOver(screen.getByLabelText('Always active'))
    fireEvent.pointerMove(ars, { pointerId: 1, clientY: 10 })
    fireEvent.pointerUp(ars, { pointerId: 1 })

    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
    expect(readCurrencyPrefs().active).toEqual(['SAT', 'USD', 'ARS'])
  })

  it('leaves the order alone when the row is dropped outside the list', () => {
    render(<CurrenciesScreen />)
    const usd = grip('US Dollar')

    fireEvent.pointerDown(usd, { pointerId: 1, clientY: 100 })
    pointerOver(search())
    fireEvent.pointerMove(usd, { pointerId: 1, clientY: 400 })
    fireEvent.pointerUp(usd, { pointerId: 1 })

    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
  })

  it('ends the drag when the gesture is cancelled by the system', () => {
    render(<CurrenciesScreen />)
    const usd = grip('US Dollar')

    fireEvent.pointerDown(usd, { pointerId: 1, clientY: 100 })
    pointerOver(screen.getByRole('button', { name: 'Remove Argentine Peso' }))
    fireEvent.pointerMove(usd, { pointerId: 1, clientY: 170 })
    fireEvent.pointerCancel(usd, { pointerId: 1 })

    // The floating copy of the row is gone and no currency was lost.
    expect(screen.getAllByText('US Dollar')).toHaveLength(1)
    expect(activeNames()).toHaveLength(2)
  })

  it('ignores a pointer that moves over the grip without pressing it', () => {
    render(<CurrenciesScreen />)
    pointerOver(screen.getByRole('button', { name: 'Remove Argentine Peso' }))

    fireEvent.pointerMove(grip('US Dollar'), { pointerId: 1, clientY: 170 })
    fireEvent.pointerUp(grip('US Dollar'), { pointerId: 1 })

    expect(activeNames()).toEqual(['US Dollar', 'Argentine Peso'])
  })
})
