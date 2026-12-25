import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { AmountKeypad } from '@/components/wallet/shared/amount-keypad'
import { useAmountCurrencyInput } from '@/components/wallet/shared/use-amount-currency-input'
import {
  __resetCurrenciesCacheForTests,
  currenciesActions
} from '@/lib/client/currencies-store'

const press = async (...keys: string[]) => {
  const user = userEvent.setup()
  for (const key of keys)
    await user.click(screen.getByRole('button', { name: `Enter ${key}` }))
}
const typed = () => screen.getByTestId('typed').textContent
const sats = () => screen.getByTestId('sats').textContent

function Amount({ initialSats }: { initialSats?: number }) {
  const amount = useAmountCurrencyInput(initialSats)
  return (
    <>
      <output data-testid="typed">{amount.value}</output>
      <output data-testid="sats">{amount.canonicalAmount ?? 'none'}</output>
      <AmountKeypad
        value={amount.value}
        onChange={amount.onAmountChange}
        integerOnly={amount.integerOnly}
        fixedDecimalDigits={amount.fixedDecimalDigits}
        maxDecimalDigits={amount.maxDecimalDigits}
      />
    </>
  )
}

beforeEach(() => {
  window.localStorage.clear()
  __resetCurrenciesCacheForTests()
  act(() => {
    currenciesActions.add('BTC')
    currenciesActions.select('BTC')
  })
})

describe('an amount in bitcoin', () => {
  it('takes digits up to one sat and no further', async () => {
    render(<Amount initialSats={12_300} />)
    expect(typed()).toBe('0.000123')

    await press('4')
    expect(typed()).toBe('0.0001234')
    // Only the first zero fits.
    await press('00')
    expect(typed()).toBe('0.00012340')
    expect(sats()).toBe('12340')

    await press('9')
    expect(typed()).toBe('0.00012340')
    expect(sats()).toBe('12340')
  })

  // The keypad has no decimal point, so from an empty amount only whole
  // bitcoins can be typed. It should fill the last digits first, as it does
  // with cents.
  it.fails(
    'can be typed from nothing when it is under one bitcoin',
    async () => {
      render(<Amount />)

      await press('5', '0', '0')

      expect(sats()).toBe('500')
    }
  )
})
