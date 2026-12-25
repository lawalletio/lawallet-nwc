import { useState } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RecipientInput } from '@/components/admin/swaps/recipient-input'
import {
  clearSwapRecipients,
  swapRecipients
} from '@/lib/client/swap-recipients-store'
import { ACCOUNT, CBU } from '@/tests/helpers/swap-ui-fixtures'

const OTHER_CBU = '0720000088000012345678'
const OTHER = {
  cvu: OTHER_CBU,
  alias: null,
  bank: 'Banco Santander',
  icon: null,
  owners: [{ type: 'J' as const, cuit: '30712345678', name: 'ACME SA' }]
}

function setup(initial = '') {
  const onPick = vi.fn()
  const onSubmit = vi.fn()
  function Host() {
    const [value, setValue] = useState(initial)
    return (
      <RecipientInput
        value={value}
        onChange={setValue}
        onPick={onPick}
        onSubmit={onSubmit}
        invalid={false}
      />
    )
  }
  render(<Host />)
  return { onPick, onSubmit, input: screen.getByRole('combobox') }
}

const options = () => within(screen.getByRole('listbox')).getAllByRole('option')

beforeEach(() => {
  clearSwapRecipients()
  // Remembered oldest first: the list shows the most recent on top.
  swapRecipients.remember(OTHER)
  swapRecipients.remember(ACCOUNT)
})

describe('RecipientInput', () => {
  it('suggests the accounts already paid, most recent first, while the field has focus', async () => {
    // The field takes focus as the wizard opens.
    const { input } = setup()

    const [first, second] = options()
    expect(first).toHaveTextContent('Juan Perez')
    expect(first).toHaveTextContent('mi.alias.mp · Mercado Pago')
    expect(first).toHaveTextContent(CBU)
    expect(second).toHaveTextContent('ACME SA')
    expect(input).toHaveAttribute('aria-expanded', 'true')

    await userEvent.tab()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('suggests nothing when no account was paid before', async () => {
    clearSwapRecipients()
    const { input } = setup()

    await userEvent.click(input)

    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it.each([
    ['holder name', 'acme'],
    ['CBU', '0720000088'],
    ['alias', 'ALIAS.MP']
  ])('narrows the suggestions by %s as the user types', async (_, typed) => {
    const { input } = setup()

    await userEvent.type(input, typed)

    expect(options()).toHaveLength(1)
    expect(options()[0]).toHaveTextContent(
      typed === 'ALIAS.MP' ? 'Juan Perez' : 'ACME SA'
    )
  })

  it('hands the clicked account to the wizard and closes the list', async () => {
    const { input, onPick } = setup()

    await userEvent.click(input)
    await userEvent.click(options()[1])

    expect(onPick).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cvu: OTHER_CBU })
    )
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('picks with the arrow keys and Enter, wrapping around the list', async () => {
    const { input, onPick, onSubmit } = setup()

    await userEvent.click(input)
    await userEvent.keyboard('{ArrowDown}')
    expect(options()[1]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowDown}')
    expect(options()[0]).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowUp}{Enter}')

    expect(onPick).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cvu: OTHER_CBU })
    )
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('closes the list on Escape and then lets Enter continue with what was typed', async () => {
    const { input, onPick, onSubmit } = setup()

    await userEvent.click(input)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    await userEvent.keyboard('{Enter}')

    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onPick).not.toHaveBeenCalled()
  })

  it('stops suggesting once the field holds a saved alias in full', async () => {
    const { input, onSubmit } = setup()

    await userEvent.type(input, 'mi.alias.mp{Enter}')

    expect(screen.queryByRole('listbox')).toBeNull()
    expect(onSubmit).toHaveBeenCalledOnce()
  })

  it('forgets an account without picking it', async () => {
    const { input, onPick } = setup()

    await userEvent.click(input)
    await userEvent.click(
      screen.getByRole('button', { name: 'Forget ACME SA' })
    )

    expect(onPick).not.toHaveBeenCalled()
    expect(options()).toHaveLength(1)
    expect(options()[0]).toHaveTextContent('Juan Perez')
  })
})
