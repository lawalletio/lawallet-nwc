import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import {
  address,
  apiCard,
  serveConnectionMap,
  wallet
} from '@/tests/helpers/connection-map-fixtures'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { ConnectionMapMobile } from '@/components/admin/connection-map/mobile/connection-map-mobile'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ACCOUNT = {
  wallets: [
    wallet({ id: 'w1', name: 'Savings' }),
    wallet({ id: 'w2', name: 'Tips' })
  ],
  addresses: [
    address({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      remoteWalletId: 'w1',
      isPrimary: true
    })
  ],
  cards: [
    apiCard({ id: 'card-1', title: 'Everyday card', remoteWalletId: 'w1' }),
    apiCard({ id: 'card-2', title: 'Spare' }),
    apiCard({ id: 'card-3', title: 'Gift' })
  ]
}

const tab = (name: RegExp) => screen.findByRole('tab', { name })

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('ConnectionMapMobile', () => {
  it('shows nothing but a wait until the first data arrives', async () => {
    serveConnectionMap(ACCOUNT)
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    for (const path of [
      '*/api/remote-wallets',
      '*/api/wallet/addresses',
      '*/api/wallet/cards'
    ]) {
      server.use(
        http.get(path, async () => {
          await gate
          return HttpResponse.json([])
        })
      )
    }
    render(<ConnectionMapMobile />)

    await settle(60)
    expect(screen.queryByRole('tab')).toBeNull()

    release()
    expect(await tab(/Addresses/)).toBeInTheDocument()
  })

  it('counts what the account has on each tab, starting on the addresses', async () => {
    serveConnectionMap(ACCOUNT)
    render(<ConnectionMapMobile />)

    expect(await tab(/Addresses\s*1/)).toHaveAttribute('aria-selected', 'true')
    expect(await tab(/Wallets\s*2/)).toBeInTheDocument()
    expect(await tab(/Cards\s*3/)).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /Destinations/ })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Open alice details' })
    ).toBeInTheDocument()
  })

  it('shows the empty tabs, without counts, for an account with nothing', async () => {
    serveConnectionMap({})
    render(<ConnectionMapMobile />)

    expect(
      await screen.findByText('No Lightning addresses yet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Addresses' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('tab', { name: 'Wallets' }))
    expect(
      await screen.findByText('No remote wallets yet.')
    ).toBeInTheDocument()
  })

  it('does not say there is no address when they cannot be read', async () => {
    serveConnectionMap(ACCOUNT)
    respondError('get', '/api/wallet/addresses', 500, 'Something broke')
    render(<ConnectionMapMobile />)
    await tab(/Wallets/)
    await settle(60)

    expect(screen.queryByText('No Lightning addresses yet.')).toBeNull()
    expect(
      screen.getByText('Could not read your addresses')
    ).toBeInTheDocument()

    serveConnectionMap(ACCOUNT)
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByRole('button', { name: 'Open alice details' })
    ).toBeInTheDocument()
  })

  it.each([
    ['/api/remote-wallets', /Wallets/, 'Could not read your wallets'],
    ['/api/wallet/cards', /Cards/, 'Could not read your cards']
  ] as const)('says so in its tab when %s fails', async (path, name, text) => {
    serveConnectionMap(ACCOUNT)
    respondError('get', path, 500, 'Something broke')
    render(<ConnectionMapMobile />)
    await userEvent.click(await tab(name))

    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('does not let a wallet be unbound while the wallets could not be read', async () => {
    const account = {
      ...ACCOUNT,
      addresses: [{ ...ACCOUNT.addresses[0], remoteWalletName: 'Savings' }]
    }
    serveConnectionMap(account)
    respondError('get', '/api/remote-wallets', 500, 'Something broke')
    render(<ConnectionMapMobile />)

    expect(
      await screen.findByRole('button', { name: 'Savings' })
    ).toBeDisabled()
    expect(screen.getByText('Could not read your wallets')).toBeInTheDocument()

    await userEvent.click(await tab(/Cards/))
    expect(
      await screen.findByRole('button', { name: 'Unknown wallet' })
    ).toBeDisabled()
    for (const chip of screen.getAllByRole('button', {
      name: 'Primary wallet'
    }))
      expect(chip).toBeDisabled()

    // The detail does not say it has none, either.
    await userEvent.click(
      screen.getByRole('button', { name: 'Open Everyday card details' })
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Unknown wallet')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')

    serveConnectionMap(account)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Savings' })).toBeEnabled()
    expect(screen.queryByText('Could not read your wallets')).toBeNull()
  })

  it('says when the forwarding destinations could not be read, and reads them again', async () => {
    const account = {
      ...ACCOUNT,
      actions: [
        {
          walletId: 'w1',
          enabled: true,
          destinations: [{ address: 'x@y.example', allocationBps: 10000 }]
        }
      ]
    }
    serveConnectionMap(account)
    respondError(
      'get',
      '/api/remote-wallets/forwarding-map',
      500,
      'Something broke'
    )
    render(<ConnectionMapMobile />)

    expect(
      await screen.findByText('Could not read your forwarding destinations')
    ).toBeInTheDocument()

    serveConnectionMap(account)
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await tab(/Destinations/)).toBeInTheDocument()
    expect(
      screen.queryByText('Could not read your forwarding destinations')
    ).toBeNull()
  })

  it('opens the address that is tapped, marked primary through its wallet', async () => {
    serveConnectionMap(ACCOUNT)
    render(<ConnectionMapMobile />)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open alice details' })
    )

    const dialog = await screen.findByRole('dialog', {
      name: 'Lightning address'
    })
    expect(within(dialog).getByText('@lawallet.example')).toBeInTheDocument()
    // The wallet behind the primary address is the primary wallet.
    expect(
      within(
        within(dialog).getByRole('button', { name: /Savings/ })
      ).getByLabelText('Primary')
    ).toBeInTheDocument()
  })

  it('opens a wallet from the wallets tab, listed with what is bound to it', async () => {
    serveConnectionMap(ACCOUNT)
    render(<ConnectionMapMobile />)

    await userEvent.click(await tab(/Wallets/))
    const savings = await screen.findByRole('button', { name: /Savings/ })
    expect(savings).toHaveTextContent('alice')
    expect(savings).toHaveTextContent('Everyday card')
    await userEvent.click(savings)

    expect(
      await screen.findByRole('dialog', { name: /Savings/ })
    ).toBeInTheDocument()
  })

  it('opens a card from the cards tab', async () => {
    serveConnectionMap(ACCOUNT)
    render(<ConnectionMapMobile />)

    await userEvent.click(await tab(/Cards/))
    await userEvent.click(
      await screen.findByRole('button', { name: 'Open Spare details' })
    )

    const dialog = await screen.findByRole('dialog', { name: /Spare/ })
    expect(within(dialog).getByText('Unpaired')).toBeInTheDocument()
  })

  it('adds a destinations tab once something is forwarded', async () => {
    serveConnectionMap({
      ...ACCOUNT,
      actions: [
        {
          walletId: 'w2',
          enabled: true,
          destinations: [{ address: 'team@example.com', allocationBps: 10_000 }]
        }
      ]
    })
    render(<ConnectionMapMobile />)

    await userEvent.click(await tab(/Destinations\s*1/))

    expect(await screen.findByText('team@example.com')).toBeInTheDocument()
  })
})
