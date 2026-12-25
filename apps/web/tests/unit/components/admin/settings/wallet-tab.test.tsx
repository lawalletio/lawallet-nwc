import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { WalletTab } from '@/components/admin/settings/wallet-tab'
import { clearApiCache } from '@/lib/client/hooks/use-api'

type Patch = Record<string, string>

const WALLETS = [
  { id: 'w-treasury', name: 'Treasury', type: 'NWC', status: 'ACTIVE' },
  { id: 'w-personal', name: 'Personal', type: 'NWC', status: 'ACTIVE' },
  { id: 'w-old', name: 'Retired', type: 'NWC', status: 'DISABLED' }
]

/**
 * Plays the settings API: GET answers what is stored, POST merges the patch
 * unless `refuse` names a reason. Returns the patches the server accepted
 * or refused, in order.
 */
function serveSettings(stored: Patch = {}, refuse?: string) {
  const patches: Patch[] = []
  const tokens: (string | null)[] = []
  server.use(
    http.get('*/api/settings', () => HttpResponse.json(stored)),
    http.post('*/api/settings', async ({ request }) => {
      const patch = (await request.json()) as Patch
      patches.push(patch)
      tokens.push(request.headers.get('authorization'))
      if (refuse) {
        return HttpResponse.json(
          { error: { message: refuse, code: 'VALIDATION_ERROR' } },
          { status: 400 }
        )
      }
      Object.assign(stored, patch)
      return HttpResponse.json({})
    })
  )
  return { patches, tokens }
}

async function mount() {
  const user = userEvent.setup()
  render(<WalletTab />)
  await screen.findByText('General maintenance')
  return user
}

/** A switch row carries no label wiring: find the switch beside its title. */
function switchFor(title: string) {
  let node = screen.getByText(title).parentElement
  while (node && !within(node).queryByRole('switch')) node = node.parentElement
  return within(node!).getByRole('switch')
}

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets', WALLETS)
  respond('get', '/api/users/me', { lightningAddress: null })
})

describe('WalletTab', () => {
  it('shows the stored state of every switch, with the documented defaults for unset ones', async () => {
    serveSettings({ maintenance_enabled: 'true', lncurl_enabled: 'true' })
    await mount()

    expect(switchFor('General maintenance')).toBeChecked()
    // Unset: user registration and the free card address default to on.
    expect(switchFor('User registration')).toBeChecked()
    expect(switchFor('Free Lightning Address')).toBeChecked()
    expect(switchFor('Paid registration')).not.toBeChecked()
    expect(switchFor('Sats bonus')).not.toBeChecked()
    expect(switchFor('Enable LNCurl')).toBeChecked()
    expect(switchFor('Autocreate wallet on new account')).not.toBeChecked()
  })

  it('saves maintenance mode as chosen, sending only that setting', async () => {
    const { patches, tokens } = serveSettings()
    const user = await mount()

    await user.click(switchFor('General maintenance'))

    await waitFor(() =>
      expect(patches).toEqual([{ maintenance_enabled: 'true' }])
    )
    expect(tokens).toEqual([`Bearer ${JWT}`])
    await waitFor(() => expect(switchFor('General maintenance')).toBeEnabled())
    expect(switchFor('General maintenance')).toBeChecked()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("puts maintenance back and shows the server's error when the save is refused", async () => {
    serveSettings({}, 'Setting refused')
    const user = await mount()

    await user.click(switchFor('General maintenance'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
    expect(switchFor('General maintenance')).not.toBeChecked()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('closes registration to non-admins when the switch is turned off', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.click(switchFor('User registration'))

    await waitFor(() =>
      expect(patches).toEqual([{ registration_user_enabled: 'false' }])
    )
  })

  it('does not enable paid registration until a payment address exists, and says so', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.click(switchFor('Paid registration'))

    expect(
      screen.getByText('Enter a payment address to activate paid registration.')
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Price')).toHaveDisplayValue('21')
    await settle()
    expect(patches).toHaveLength(0)
  })

  it('enables paid registration with the address and price on screen once the address is entered', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    await user.click(switchFor('Paid registration'))

    await user.type(
      screen.getByLabelText('Payment address'),
      'Treasury@LaCrypta.ar'
    )
    await user.tab()

    await waitFor(() =>
      expect(patches).toEqual([
        {
          registration_ln_enabled: 'true',
          registration_ln_address: 'treasury@lacrypta.ar',
          registration_price: '21'
        }
      ])
    )
    expect(
      screen.queryByText(
        'Enter a payment address to activate paid registration.'
      )
    ).toBeNull()
  })

  it('does not save a payment address that is not a lightning address', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    await user.click(switchFor('Paid registration'))

    await user.type(screen.getByLabelText('Payment address'), 'not-an-address')
    await user.tab()

    expect(screen.getByLabelText('Payment address')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    await settle()
    expect(patches).toHaveLength(0)
  })

  it('saves a new price together with the address it is charged to', async () => {
    const { patches } = serveSettings({
      registration_ln_enabled: 'true',
      registration_ln_address: 'treasury@lacrypta.ar',
      registration_price: '21'
    })
    const user = await mount()

    await user.clear(screen.getByLabelText('Price'))
    await user.type(screen.getByLabelText('Price'), '500')
    await user.tab()

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toEqual({
      registration_ln_enabled: 'true',
      registration_ln_address: 'treasury@lacrypta.ar',
      registration_price: '500'
    })
  })

  it('turns paid registration off at once', async () => {
    const { patches } = serveSettings({
      registration_ln_enabled: 'true',
      registration_ln_address: 'treasury@lacrypta.ar',
      registration_price: '100'
    })
    const user = await mount()

    await user.click(switchFor('Paid registration'))

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toMatchObject({ registration_ln_enabled: 'false' })
    expect(screen.queryByLabelText('Payment address')).toBeNull()
  })

  // The field that goes away saves its pending edit after the switch did.
  it.each([
    [
      'Paid registration',
      'Price',
      'registration_ln_enabled',
      {
        registration_ln_enabled: 'true',
        registration_ln_address: 'treasury@lacrypta.ar',
        registration_price: '100'
      }
    ],
    [
      'Sats bonus',
      'Amount',
      'card_sats_bonus_enabled',
      {
        card_sats_bonus_enabled: 'true',
        card_sats_bonus_amount: '100',
        card_sats_bonus_wallet_id: 'w-treasury'
      }
    ]
  ])(
    'stays off when %s is turned off right after typing',
    async (title, label, key, stored) => {
      const { patches } = serveSettings(stored)
      await mount()

      // No blur between the two, as a tap on some browsers.
      fireEvent.change(screen.getByLabelText(label), {
        target: { value: '500' }
      })
      fireEvent.click(switchFor(title))

      await waitFor(() => expect(switchFor(title)).toBeEnabled())
      await settle()
      expect(patches.length).toBeGreaterThan(0)
      expect(patches.map(p => p[key])).not.toContain('true')
      expect(patches.at(-1)).toMatchObject({ [key]: 'false' })
      expect(Object.values(patches.at(-1)!)).toContain('500')
    }
  )

  it("keeps paid registration off and shows the server's error when the payment address cannot be reached", async () => {
    serveSettings(
      {
        registration_ln_enabled: 'false',
        registration_ln_address: 'treasury@lacrypta.ar'
      },
      'Payment address did not answer'
    )
    const user = await mount()

    await user.click(switchFor('Paid registration'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Payment address did not answer')
    )
    expect(switchFor('Paid registration')).not.toBeChecked()
    expect(switchFor('Paid registration')).toBeEnabled()
  })

  it('saves who is exempt from the registration fee', async () => {
    const { patches } = serveSettings({
      registration_ln_enabled: 'true',
      registration_ln_address: 'treasury@lacrypta.ar'
    })
    const user = await mount()

    expect(switchFor('Admins & operators bypass payment')).toBeChecked()
    await user.click(switchFor('First address free'))
    await waitFor(() => expect(patches).toHaveLength(1))
    await user.click(switchFor('Admins & operators bypass payment'))

    await waitFor(() =>
      expect(patches).toEqual([
        { registration_first_free: 'true' },
        { registration_admin_bypass: 'false' }
      ])
    )
  })

  it('stops giving cardholders a free address when that bonus is turned off', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.click(switchFor('Free Lightning Address'))

    await waitFor(() =>
      expect(patches).toEqual([{ card_free_ln_enabled: 'false' }])
    )
  })

  it('does not enable the sats bonus until a treasury wallet is chosen, and offers only active wallets', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.click(switchFor('Sats bonus'))

    expect(
      screen.getByText(
        'Select a funded Remote Wallet to activate the sats bonus.'
      )
    ).toBeInTheDocument()
    await settle()
    expect(patches).toHaveLength(0)

    await user.click(screen.getByRole('combobox', { name: 'Treasury wallet' }))
    expect(
      await screen.findByRole('option', { name: 'Treasury' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Retired' })).toBeNull()
  })

  it('enables the sats bonus with the amount and exactly the wallet chosen', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    await user.click(switchFor('Sats bonus'))

    await user.click(screen.getByRole('combobox', { name: 'Treasury wallet' }))
    await user.click(await screen.findByRole('option', { name: 'Treasury' }))

    await waitFor(() =>
      expect(patches).toEqual([
        {
          card_sats_bonus_enabled: 'true',
          card_sats_bonus_amount: '1000',
          card_sats_bonus_wallet_id: 'w-treasury'
        }
      ])
    )
  })

  it("shows the server's error when the treasury wallet is refused", async () => {
    serveSettings({}, 'Setting refused')
    const user = await mount()
    await user.click(switchFor('Sats bonus'))

    await user.click(screen.getByRole('combobox', { name: 'Treasury wallet' }))
    await user.click(await screen.findByRole('option', { name: 'Treasury' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
  })

  it('goes back to the stored treasury wallet when the change is refused', async () => {
    serveSettings(
      {
        card_sats_bonus_enabled: 'true',
        card_sats_bonus_amount: '1000',
        card_sats_bonus_wallet_id: 'w-treasury'
      },
      'Setting refused'
    )
    const user = await mount()
    const wallet = () =>
      screen.getByRole('combobox', { name: 'Treasury wallet' })
    await user.click(wallet())
    await user.click(await screen.findByRole('option', { name: 'Personal' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())

    expect(wallet()).toHaveTextContent('Treasury')
  })

  it('saves a new bonus amount with the wallet that pays it', async () => {
    const { patches } = serveSettings({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '1000',
      card_sats_bonus_wallet_id: 'w-treasury'
    })
    const user = await mount()

    await user.clear(screen.getByLabelText('Amount'))
    await user.type(screen.getByLabelText('Amount'), '2100')
    await user.tab()

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toEqual({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '2100',
      card_sats_bonus_wallet_id: 'w-treasury'
    })
  })

  it('disables the bonus instead of saving an amount of zero', async () => {
    const { patches } = serveSettings({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '1000',
      card_sats_bonus_wallet_id: 'w-treasury'
    })
    const user = await mount()

    await user.clear(screen.getByLabelText('Amount'))
    await user.type(screen.getByLabelText('Amount'), '0')
    await user.tab()

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toEqual({ card_sats_bonus_enabled: 'false' })
  })

  it('keeps an amount typed before the treasury wallet is chosen', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    await user.click(switchFor('Sats bonus'))
    const amount = screen.getByLabelText('Amount')

    await user.clear(amount)
    await user.type(amount, '2100')
    await user.tab()

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toEqual({ card_sats_bonus_enabled: 'false' })
    expect(switchFor('Sats bonus')).toBeChecked()
    expect(amount).toHaveDisplayValue('2100')
  })

  it('shows the bonus off after an amount of zero turned it off', async () => {
    const { patches } = serveSettings({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '1500',
      card_sats_bonus_wallet_id: 'w-treasury'
    })
    const user = await mount()

    await user.clear(screen.getByLabelText('Amount'))
    await user.type(screen.getByLabelText('Amount'), '0')
    await user.tab()
    await waitFor(() => expect(patches).toHaveLength(1))
    await settle()

    expect(switchFor('Sats bonus')).not.toBeChecked()

    // Turning it on again starts from the amount still stored.
    await user.click(switchFor('Sats bonus'))
    await waitFor(() => expect(patches).toHaveLength(2))
    expect(patches[1]).toMatchObject({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '1500'
    })
    expect(switchFor('Sats bonus')).toBeChecked()
  })

  it("keeps the sats bonus off and shows the server's error when enabling is refused", async () => {
    serveSettings(
      {
        card_sats_bonus_enabled: 'false',
        card_sats_bonus_wallet_id: 'w-treasury'
      },
      'Setting refused'
    )
    const user = await mount()

    await user.click(switchFor('Sats bonus'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
    expect(switchFor('Sats bonus')).not.toBeChecked()
  })

  it('enables LNCurl and reveals its server and automation settings', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    expect(screen.queryByLabelText('Server URL')).toBeNull()

    await user.click(switchFor('Enable LNCurl'))

    await waitFor(() => expect(patches).toEqual([{ lncurl_enabled: 'true' }]))
    expect(screen.getByLabelText('Server URL')).toHaveValue(
      'https://lncurl.lol/'
    )
    expect(
      screen.getByText(/0 sats the wallet is permanently destroyed/)
    ).toBeInTheDocument()
  })

  it('turns the automation off together with LNCurl so it cannot fire while disabled', async () => {
    const { patches } = serveSettings({
      lncurl_enabled: 'true',
      lncurl_auto_create: 'true',
      lncurl_auto_recreate: 'true'
    })
    const user = await mount()

    await user.click(switchFor('Enable LNCurl'))

    await waitFor(() =>
      expect(patches).toEqual([
        {
          lncurl_enabled: 'false',
          lncurl_auto_create: 'false',
          lncurl_auto_recreate: 'false'
        }
      ])
    )
  })

  it('keeps showing the automation as on when turning LNCurl off is refused', async () => {
    serveSettings(
      { lncurl_enabled: 'true', lncurl_auto_create: 'true' },
      'Setting refused'
    )
    const user = await mount()

    await user.click(switchFor('Enable LNCurl'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
    expect(switchFor('Enable LNCurl')).toBeChecked()
    expect(switchFor('Autocreate wallet on new account')).toBeChecked()
  })

  it('saves the LNCurl server the admin typed, and the default when it is left empty', async () => {
    const { patches } = serveSettings({ lncurl_enabled: 'true' })
    const user = await mount()
    const url = screen.getByLabelText('Server URL')

    await user.clear(url)
    await user.type(url, 'https://faucet.example.com/')
    await user.tab()
    await waitFor(() =>
      expect(patches).toEqual([
        { lncurl_server_url: 'https://faucet.example.com/' }
      ])
    )

    await user.clear(url)
    await user.tab()
    await waitFor(() =>
      expect(patches[1]).toEqual({ lncurl_server_url: 'https://lncurl.lol/' })
    )
  })

  it('saves each LNCurl automation under its own setting', async () => {
    const { patches } = serveSettings({ lncurl_enabled: 'true' })
    const user = await mount()

    await user.click(switchFor('Autocreate wallet on new account'))
    await waitFor(() => expect(patches).toHaveLength(1))
    await user.click(switchFor('Recreate when a wallet dies'))

    await waitFor(() =>
      expect(patches).toEqual([
        { lncurl_auto_create: 'true' },
        { lncurl_auto_recreate: 'true' }
      ])
    )
  })
})
