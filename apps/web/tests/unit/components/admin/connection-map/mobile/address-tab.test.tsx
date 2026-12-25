import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import { address, wallet } from '@/tests/helpers/connection-map-fixtures'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast }))
// The bottom sheet (vaul) reads layout happy-dom does not have and never
// finishes closing there, so the rows it is handed are rendered plainly, as in
// connection-map-mobile-row-semantics.test.tsx.
vi.mock(
  '@/components/admin/connection-map/mobile/wallet-picker-drawer',
  () => ({
    WalletPickerDrawer: ({
      open,
      title,
      rows,
      busy
    }: {
      open: boolean
      title: string
      rows: {
        key: string
        label: string
        sublabel?: string
        active: boolean
        onSelect: () => void
      }[]
      busy?: boolean
    }) =>
      open ? (
        <div role="dialog" aria-label={title}>
          {rows.map(row => (
            <button
              key={row.key}
              type="button"
              disabled={busy}
              aria-pressed={row.active}
              onClick={row.onSelect}
            >
              {row.label} ({row.sublabel})
            </button>
          ))}
        </div>
      ) : null
  })
)

import { AddressTab } from '@/components/admin/connection-map/mobile/address-tab'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const WALLETS = [
  wallet({ id: 'w1', name: 'Savings', isDefault: true }),
  wallet({ id: 'w2', name: 'Tips' })
]
const ALICE = address({
  username: 'alice',
  mode: 'CUSTOM_NWC',
  remoteWalletId: 'w1',
  isPrimary: true
})
const BOB = address({ username: 'bob' })

function setup(addresses = [ALICE, BOB]) {
  const onOpenDetail = vi.fn()
  render(
    <AddressTab
      addresses={addresses}
      wallets={WALLETS}
      onOpenDetail={onOpenDetail}
    />
  )
  return { onOpenDetail }
}

/** The binding chip of an address: the button next to its details button. */
const chip = (username: string) =>
  within(
    screen.getByRole('button', { name: `Open ${username} details` })
      .parentElement!
  ).getAllByRole('button')[1]

async function openPicker(username: string) {
  await userEvent.click(chip(username))
  return screen.findByRole('dialog', { name: `Bind ${username}` })
}

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
})

describe('AddressTab', () => {
  it('says so when the account has no address', () => {
    setup([])

    expect(screen.getByText('No Lightning addresses yet.')).toBeInTheDocument()
  })

  it('shows where each address is bound', () => {
    setup([
      ALICE,
      BOB,
      address({ username: 'shop', mode: 'ALIAS', redirect: 'shop@x.com' }),
      address({ username: 'split', mode: 'PROXY_ALIAS', redirect: 'a@x.com' }),
      address({ username: 'lost', mode: 'CUSTOM_NWC', remoteWalletId: 'gone' })
    ])

    expect(chip('alice')).toHaveTextContent('Savings')
    expect(chip('bob')).toHaveTextContent('Idle')
    expect(chip('shop')).toHaveTextContent('Alias')
    expect(chip('split')).toHaveTextContent('Deferred proxy')
    expect(chip('lost')).toHaveTextContent('Unknown wallet')
    expect(
      within(
        screen.getByRole('button', { name: 'Open alice details' })
      ).getByLabelText('Primary')
    ).toBeInTheDocument()
  })

  it('offers every wallet and a disconnect when the binding is tapped, changing nothing yet', async () => {
    const puts = respond('put', '/api/wallet/addresses/bob', BOB)
    const { onOpenDetail } = setup()

    const picker = await openPicker('bob')

    const rows = within(picker).getAllByRole('button')
    expect(rows.map(row => row.textContent)).toEqual([
      'Savings (Primary wallet)',
      'Tips (NWC)',
      'Disconnect (No wallet (idle))'
    ])
    // The current binding is the marked row: bob is idle.
    expect(rows.map(row => row.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'true'
    ])
    await settle()
    expect(puts).toHaveLength(0)
    expect(onOpenDetail).not.toHaveBeenCalled()
  })

  it('binds the address to the picked wallet and closes the picker', async () => {
    const puts = respond(
      'put',
      '/api/wallet/addresses/bob',
      address({ username: 'bob', mode: 'CUSTOM_NWC', remoteWalletId: 'w2' })
    )
    setup()

    const picker = await openPicker('bob')
    await userEvent.click(within(picker).getByRole('button', { name: /Tips/ }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('bob updated')
    )
    expect(puts.map(p => p.body)).toEqual([
      { mode: 'CUSTOM_NWC', remoteWalletId: 'w2' }
    ])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('sends one rebind: the row is locked while it is sent', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let received = 0
    server.use(
      http.put('*/api/wallet/addresses/bob', async () => {
        received += 1
        await gate
        return HttpResponse.json(
          address({ username: 'bob', mode: 'CUSTOM_NWC', remoteWalletId: 'w2' })
        )
      })
    )
    setup()

    const picker = await openPicker('bob')
    const tips = within(picker).getByRole('button', { name: /Tips/ })
    await userEvent.click(tips)
    await waitFor(() => expect(tips).toBeDisabled())
    await userEvent.click(tips)

    release()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(received).toBe(1)
  })

  it('disconnects the address from its wallet', async () => {
    const puts = respond(
      'put',
      '/api/wallet/addresses/alice',
      address({ username: 'alice', isPrimary: true })
    )
    setup()

    const picker = await openPicker('alice')
    expect(
      within(picker).getByRole('button', { name: /Savings/ })
    ).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(
      within(picker).getByRole('button', { name: /Disconnect/ })
    )

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('alice updated')
    )
    expect(puts.map(p => p.body)).toEqual([{ mode: 'IDLE' }])
  })

  it('shows the server reason when the rebind is refused and keeps the picker open', async () => {
    respondError('put', '/api/wallet/addresses/bob', 409, 'Wallet is revoked')
    setup()

    const picker = await openPicker('bob')
    await userEvent.click(within(picker).getByRole('button', { name: /Tips/ }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet is revoked')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Bind bob' })).toBeInTheDocument()
  })
})
