import type { ReactNode } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  makeInvoice: vi.fn(),
  payLnurl: vi.fn(),
  configure: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: mocks.toastError }
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/lib/client/nwc', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nwc')>()),
  makeInvoice: mocks.makeInvoice,
  payLnurl: mocks.payLnurl
}))
vi.mock('@/lib/client/hooks/use-remote-wallet-forwarding', () => ({
  useRemoteWalletForwardingMutations: () => ({
    configure: mocks.configure,
    loading: false
  })
}))

import { SwapWizard } from '@/components/admin/swaps/swap-wizard'
import { CardEmulator } from '@/components/admin/emulator/card-emulator'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { WalletTab } from '@/components/admin/settings/wallet-tab'
import { CreateWithdrawLinkDialog } from '@/components/admin/withdraw-links/create-withdraw-link-dialog'
import { CashOutScreen } from '@/components/wallet/cash-out/cash-out-screen'
import { CreateProxyWalletDialog } from '@/components/wallet/create-proxy-wallet-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { I18nProvider, setLocalePreference } from '@/lib/client/i18n'

const CBU = '0000003100010000000001'
const QUOTE_PATH = '/api/wallet/swaps/quote'
const WALLET = {
  id: 'w-1',
  name: 'Main wallet',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: true
}
const ARS_UNCLEAR =
  'That amount is not clear. Write it like 20000 or 20.000,50.'
const SATS_UNCLEAR = 'Sats are whole. Write them like 1000 or 1,000.'

let settings: Record<string, string>

function setup(ui: ReactNode) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<I18nProvider>{ui}</I18nProvider>)
  return user
}
type User = ReturnType<typeof setup>

const debounce = () => act(() => vi.advanceTimersByTimeAsync(1500))
const button = (name: string | RegExp) => screen.getByRole('button', { name })

/** Typed key by key, or pasted in one go. */
const WAYS = [
  ['typed', (user: User, text: string) => user.type(activeField(), text)],
  ['pasted', (user: User, text: string) => user.paste(text)]
] as const
const activeField = () => document.activeElement as HTMLElement

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  setLocalePreference('en')
  settings = {}
  respond('get', '/api/settings', () => settings)
  respond('get', '/api/users/me', {})
  respond('get', '/.well-known/lnurlp/alice', {})
  respond('get', '/api/remote-wallets', [WALLET])
  respond('get', '/api/remote-wallets/w-1/balance', { balanceSats: 5_000_000 })
  respond('get', '/api/remote-wallets/w-1/connection-string', {
    connectionString: 'nostr+walletconnect://wallet'
  })
})

afterEach(() => {
  setLocalePreference(null)
  vi.useRealTimers()
})

describe.each(WAYS)('pesos %s in the admin swap form', (_way, enter) => {
  async function reachAmount() {
    const quotes = respond('get', QUOTE_PATH, [
      { provider: 'wapu', sats: 12_500, arsPerBtc: 80_000_000, minArs: null }
    ])
    const orders = respond('post', '/api/wallet/swaps', {
      id: 'swap-1',
      amountSats: 12_500
    })
    const user = setup(<SwapWizard onDone={vi.fn()} />)
    await user.type(
      screen.getByRole('combobox', { name: 'Alias, CBU or CVU' }),
      CBU
    )
    await user.type(screen.getByLabelText('Account holder'), 'Juan Perez')
    await user.click(button('Continue'))
    await user.click(await screen.findByLabelText('Amount in ARS'))
    return { user, quotes, orders }
  }

  it.each([
    ['20.000', 20_000, '20.000 ARS'],
    ['10000,50', 10_000.5, '10.000,5 ARS'],
    ['10000.50', 10_000.5, '10.000,5 ARS']
  ])('orders %s as it was written', async (text, amountArs, understood) => {
    const { user, quotes, orders } = await reachAmount()

    await enter(user, text)
    await debounce()

    expect(screen.getByLabelText('Amount in ARS')).toHaveValue(text)
    expect(screen.getByText(understood)).toBeInTheDocument()
    await screen.findByRole('button', { name: /Wapu/ })
    expect(quotes.at(-1)!.path).toBe(`${QUOTE_PATH}?amountArs=${amountArs}`)
    await user.click(button('Review'))
    await waitFor(() => expect(orders).toHaveLength(1))
    expect(orders[0].body).toMatchObject({ amountArs })
  })

  it('does not go on with an amount that can be read in two ways', async () => {
    const { user } = await reachAmount()

    await enter(user, '20,000')
    await debounce()

    expect(screen.getByText(ARS_UNCLEAR)).toBeInTheDocument()
    expect(screen.getByLabelText('Amount in ARS')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    expect(button('Review')).toBeDisabled()
  })
})

describe.each([
  {
    locale: 'en',
    amount: 'Amount in pesos',
    destination: 'CBU, CVU or alias',
    holder: 'Account holder name',
    next: 'Continue',
    receive: 'They receive',
    unclear: ARS_UNCLEAR
  },
  {
    locale: 'es',
    amount: 'Monto en pesos',
    destination: 'CBU, CVU o alias',
    holder: 'Titular de la cuenta',
    next: 'Continuar',
    receive: 'Recibe',
    unclear: 'No queda claro qué monto es. Escribilo como 20000 o 20.000,50.'
  }
] as const)('pesos in the wallet cash-out, in $locale', copy => {
  async function fill(amountArs = 20_000) {
    setLocalePreference(copy.locale)
    respond('get', QUOTE_PATH, [
      { provider: 'wapu', sats: 12_500, arsPerBtc: 80_000_000, minArs: null }
    ])
    const orders = respond('post', '/api/wallet/swaps', {
      id: 'swap-1',
      provider: 'wapu',
      destination: CBU,
      amountArs,
      amountSats: 12_500,
      network: 'lightning',
      status: 'PENDING'
    })
    const user = setup(<CashOutScreen />)
    await user.type(await screen.findByLabelText(copy.destination), CBU)
    await user.type(screen.getByLabelText(copy.holder), 'Juan Perez')
    await user.click(screen.getByLabelText(copy.amount))
    return { user, orders }
  }

  it.each([
    ['20.000', 20_000, '20.000 ARS'],
    ['10000,50', 10_000.5, '10.000,5 ARS']
  ])('orders %s as it was written', async (text, amountArs, understood) => {
    const { user, orders } = await fill(amountArs)

    await user.paste(text)
    await debounce()

    expect(screen.getByText(understood)).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: /Wapu/ }))
    await user.click(button(copy.next))
    await waitFor(() => expect(orders).toHaveLength(1))
    expect(orders[0].body).toMatchObject({ amountArs })
    // The review writes it as the field did, not as the browser would.
    expect(await screen.findByText(copy.receive)).toBeInTheDocument()
    expect(screen.getByText(understood)).toBeInTheDocument()
  })

  it('stops once the amount can be read in two ways', async () => {
    const { user, orders } = await fill()
    await user.paste('20.000')
    await debounce()
    await user.click(await screen.findByRole('button', { name: /Wapu/ }))
    expect(button(copy.next)).toBeEnabled()

    await user.clear(screen.getByLabelText(copy.amount))
    await user.paste('20,000')

    // At once, while the quotes of the earlier amount are still on screen.
    expect(screen.getByText(copy.unclear)).toBeInTheDocument()
    expect(button(copy.next)).toBeDisabled()
    expect(orders).toHaveLength(0)
  })
})

describe.each(WAYS)('sats %s in a new withdraw link', (_way, enter) => {
  async function open() {
    const links = respond('post', '/api/withdraw-links', { id: 'wl-1' })
    const user = setup(<CreateWithdrawLinkDialog onCreated={vi.fn()} />)
    await user.click(button('New link'))
    await user.click(await screen.findByLabelText('Amount'))
    return { user, links }
  }

  it.each(['2100', '2,100', '2.100'])('creates a link of %s', async text => {
    const { user, links } = await open()

    await enter(user, text)
    expect(screen.getByText('2,100 sats')).toBeInTheDocument()
    await user.click(button('Create link'))

    await waitFor(() => expect(links).toHaveLength(1))
    expect(links[0].body).toMatchObject({ amountSats: 2100 })
  })

  it.each(['1.5', '1000.00'])('does not go on with %s', async text => {
    const { user, links } = await open()

    await enter(user, text)
    await user.keyboard('{Enter}')

    expect(screen.getByText(SATS_UNCLEAR)).toBeInTheDocument()
    expect(button('Create link')).toBeDisabled()
    expect(links).toHaveLength(0)
  })
})

describe('sats in the actions of a wallet', () => {
  async function open() {
    const user = setup(
      <WalletActions walletId="w-1" walletName="Main" disabled={false} />
    )
    return user
  }

  it('asks for the invoice of the amount written', async () => {
    mocks.makeInvoice.mockReturnValue(new Promise(() => {}))
    const user = await open()
    await user.click(button('Receive'))

    await user.type(screen.getByPlaceholderText('sats'), '1.5')
    expect(screen.getByText(SATS_UNCLEAR)).toBeInTheDocument()
    expect(button('Generate invoice')).toBeDisabled()

    await user.type(screen.getByPlaceholderText('sats'), '00')
    expect(screen.getByText('1,500 sats')).toBeInTheDocument()
    await waitFor(async () => {
      await user.click(button('Generate invoice'))
      expect(mocks.makeInvoice).toHaveBeenCalled()
    })
    expect(mocks.makeInvoice.mock.calls[0][1]).toBe(1500)
  })

  it('sends the amount written and nothing that is not clear', async () => {
    mocks.payLnurl.mockReturnValue(new Promise(() => {}))
    const user = await open()
    await user.click(button('Send'))
    await user.type(
      screen.getByPlaceholderText('Lightning address or invoice'),
      'alice@example.com'
    )
    await user.click(button('Continue'))
    const field = await screen.findByPlaceholderText('sats')

    await user.type(field, '1000.00{Enter}')
    expect(screen.getByText(SATS_UNCLEAR)).toBeInTheDocument()
    expect(mocks.payLnurl).not.toHaveBeenCalled()

    await user.clear(field)
    await user.type(field, '1.000{Enter}')
    await waitFor(() => expect(mocks.payLnurl).toHaveBeenCalledTimes(1))
    expect(mocks.payLnurl.mock.calls[0][2]).toBe(1000)
  })
})

it('does not tap a card for sats that are not clear', async () => {
  respond('get', '/api/cards', [
    { id: 'card-1', ntag424: { cid: '04a1b2c3', ctr: 0 } }
  ])
  const user = setup(<CardEmulator />)
  await user.click(await screen.findByRole('combobox'))
  await user.click(await screen.findByRole('option', { name: /04a1b2c3/ }))
  await user.type(
    document.querySelector<HTMLInputElement>('#emu-address')!,
    'alice@example.com'
  )
  const field = await screen.findByLabelText('Amount (sats)')

  await user.clear(field)
  await user.type(field, '1.5')
  expect(screen.getByText(SATS_UNCLEAR)).toBeInTheDocument()
  expect(button('Tap card & pay')).toBeDisabled()

  await user.type(field, '00')
  expect(screen.getByText('1,500 sats')).toBeInTheDocument()
  expect(button('Tap card & pay')).toBeEnabled()
})

describe('sats in the wallet settings', () => {
  it.each([
    [
      'Price',
      'registration_price',
      {
        registration_ln_enabled: 'true',
        registration_ln_address: 'a@example.com'
      }
    ],
    [
      'Amount',
      'card_sats_bonus_amount',
      { card_sats_bonus_enabled: 'true', card_sats_bonus_wallet_id: 'w-1' }
    ]
  ])('saves the %s as understood', async (label, key, stored) => {
    settings = stored as unknown as Record<string, string>
    const saves = respond('post', '/api/settings', {})
    const user = setup(<WalletTab />)
    const field = await screen.findByLabelText(label)

    await user.clear(field)
    await user.paste('1.5')
    await debounce()
    expect(screen.getByText(SATS_UNCLEAR)).toBeInTheDocument()
    expect(saves).toHaveLength(0)
    // Not tried and failed: the hint is enough.
    expect(mocks.toastError).not.toHaveBeenCalled()

    await user.clear(field)
    await user.paste('2.500')
    expect(screen.getByText('2,500 sats')).toBeInTheDocument()
    await debounce()
    expect(saves.at(-1)!.body).toMatchObject({ [key]: '2500' })
  })

  describe.each([
    [
      'Paid registration',
      'registration_ln_enabled',
      'registration_price',
      { registration_ln_address: 'admin@example.com' }
    ],
    [
      'Sats bonus',
      'card_sats_bonus_enabled',
      'card_sats_bonus_amount',
      { card_sats_bonus_wallet_id: 'w-1' }
    ]
  ])('the %s switch', (title, enabledKey, amountKey, stored) => {
    async function toggle(enabled: boolean, amount: string) {
      settings = {
        ...(stored as unknown as Record<string, string>),
        [enabledKey]: String(enabled),
        [amountKey]: amount
      }
      const saves = respond('post', '/api/settings', {})
      const user = setup(<WalletTab />)
      let row = await screen.findByText(title)
      while (!within(row).queryByRole('switch')) row = row.parentElement!
      const control = within(row).getByRole('switch')
      await waitFor(() =>
        expect(control).toHaveAttribute('aria-checked', String(enabled))
      )
      await user.click(control)
      await debounce()
      return { saves, control }
    }

    it('does not turn on with an amount nobody can read', async () => {
      const { saves, control } = await toggle(false, '1.5')
      expect(saves).toHaveLength(0)
      expect(control).toHaveAttribute('aria-checked', 'false')
    })

    it('turns off anyway, and leaves the stored amount alone', async () => {
      const { saves } = await toggle(true, '1.5')
      expect(saves.at(-1)!.body).toMatchObject({ [enabledKey]: 'false' })
      expect(saves.at(-1)!.body).not.toHaveProperty(amountKey)
    })

    it('takes the default when no amount is stored', async () => {
      const { saves } = await toggle(false, '')
      expect(saves.at(-1)!.body).toMatchObject({
        [enabledKey]: 'true',
        [amountKey]: expect.stringMatching(/^(21|1000)$/)
      })
    })
  })
})

describe.each([
  ['en', 'Base fee (sats)', 'Enable proxy', SATS_UNCLEAR],
  [
    'es',
    'Comisión base (sats)',
    'Activar proxy',
    'Los sats son enteros. Escribilos como 1000 o 1.000.'
  ]
] as const)(
  'base fee of a proxy wallet, in %s',
  (locale, label, save, unclear) => {
    it('goes on only with whole sats', async () => {
      setLocalePreference(locale)
      mocks.configure.mockResolvedValue({})
      const user = setup(
        <CreateProxyWalletDialog
          wallets={[WALLET as never]}
          onChanged={vi.fn()}
        />
      )
      await user.click(await screen.findByRole('button', { name: /proxy/i }))
      await user.selectOptions(document.querySelector('select')!, 'w-1')
      await user.type(
        document.querySelector<HTMLInputElement>('#proxy-wallet-destination')!,
        'alice@example.com'
      )
      const field = screen.getByLabelText(label)

      await user.clear(field)
      expect(screen.getByText(unclear)).toBeInTheDocument()
      expect(field).toBeInvalid()
      expect(button(save)).toBeDisabled()
      await user.type(field, '1.5')
      expect(screen.getByText(unclear)).toBeInTheDocument()
      expect(button(save)).toBeDisabled()

      await user.clear(field)
      await user.type(field, '1.500')
      await user.click(button(save))
      await waitFor(() => expect(mocks.configure).toHaveBeenCalledTimes(1))
      expect(mocks.configure.mock.calls[0][0]).toMatchObject({
        baseFeeSats: 1500
      })
    })
  }
)
