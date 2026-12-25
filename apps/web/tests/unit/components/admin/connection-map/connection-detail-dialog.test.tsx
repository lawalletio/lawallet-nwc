import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'
import { address, card, wallet } from '@/tests/helpers/connection-map-fixtures'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import {
  ConnectionDetailDialog,
  type ConnectionSelection
} from '@/components/admin/connection-map/connection-detail-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const WALLETS = [
  wallet({ id: 'w1', name: 'Savings', isDefault: true }),
  wallet({ id: 'w2', name: 'Old wallet', status: 'REVOKED' })
]
const ADDRESSES = [
  address({
    username: 'alice',
    mode: 'CUSTOM_NWC',
    remoteWalletId: 'w1',
    isPrimary: true,
    nwcMode: 'RECEIVE'
  }),
  address({ username: 'shop', mode: 'ALIAS', redirect: 'shop@getalby.com' }),
  address({
    username: 'split',
    mode: 'PROXY_ALIAS',
    redirect: 'team@example.com'
  })
]
const CARDS = [
  card({
    id: 'card-1',
    title: null,
    remoteWalletId: 'w1',
    lightningAddress: { username: 'alice', pubkey: 'f'.repeat(64) },
    design: {
      id: 'd1',
      description: 'Halving 2028',
      image: 'https://cdn.example/halving.png'
    }
  }),
  card({ id: 'card-2', title: 'Spare', blocked: true, remoteWalletId: 'w2' })
]

function setup(selected: ConnectionSelection) {
  const onSelect = vi.fn()
  render(
    <ConnectionDetailDialog
      selected={selected}
      onSelect={onSelect}
      addresses={ADDRESSES}
      cards={CARDS}
      wallets={WALLETS}
      domain="lawallet.example"
    />
  )
  return { onSelect }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 2100 })
})

describe('ConnectionDetailDialog', () => {
  it('stays closed while nothing is selected', () => {
    setup(null)

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the selected address with its wallet, and jumps to that wallet', async () => {
    const { onSelect } = setup({ kind: 'la', username: 'alice' })

    const dialog = screen.getByRole('dialog', { name: 'Lightning address' })
    expect(within(dialog).getByText('@lawallet.example')).toBeInTheDocument()
    expect(within(dialog).getByText('CUSTOM_NWC')).toBeInTheDocument()
    expect(within(dialog).getByText('RECEIVE')).toBeInTheDocument()
    expect(await within(dialog).findByText('2,100 sats')).toBeInTheDocument()

    await userEvent.click(
      within(dialog).getByRole('button', { name: /Savings/ })
    )

    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      kind: 'wallet',
      id: 'w1'
    })
  })

  it.each([
    ['shop', 'Redirect', 'shop@getalby.com'],
    ['split', 'Settlement destination', 'team@example.com']
  ])(
    'shows where the %s address sends its payments instead of a wallet',
    (username, label, redirect) => {
      setup({ kind: 'la', username })

      const dialog = screen.getByRole('dialog')
      expect(within(dialog).getByText(label)).toBeInTheDocument()
      expect(within(dialog).getByText(redirect)).toBeInTheDocument()
      expect(within(dialog).queryByText('Bound wallet')).toBeNull()
      expect(within(dialog).queryByText('Balance')).toBeNull()
    }
  )

  it('shows the selected card and jumps to its owner address or its wallet', async () => {
    const { onSelect } = setup({ kind: 'card', id: 'card-1' })

    const dialog = screen.getByRole('dialog')
    expect(
      within(dialog).getByRole('img', { name: 'Halving 2028' })
    ).toBeInTheDocument()
    expect(within(dialog).getByText('Paired')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'alice' }))
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Savings' })
    )

    expect(onSelect.mock.calls).toEqual([
      [{ kind: 'la', username: 'alice' }],
      [{ kind: 'wallet', id: 'w1' }]
    ])
  })

  it('shows a blocked card as blocked, with no balance for its revoked wallet', () => {
    setup({ kind: 'card', id: 'card-2' })

    const dialog = screen.getByRole('dialog', { name: /Spare/ })
    expect(within(dialog).getByText('Blocked')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Balance idle')).toBeInTheDocument()
  })

  it('shows the selected wallet', () => {
    setup({ kind: 'wallet', id: 'w1' })

    expect(screen.getByRole('dialog', { name: /Savings/ })).toBeInTheDocument()
  })

  it.each([
    [{ kind: 'la', username: 'gone' }],
    [{ kind: 'wallet', id: 'gone' }],
    [{ kind: 'card', id: 'gone' }]
  ] as [ConnectionSelection][])(
    'shows an empty dialog when the selected item no longer exists (%o)',
    selected => {
      setup(selected)

      const dialog = screen.getByRole('dialog')
      expect(within(dialog).queryByRole('heading')).toBeNull()
      expect(within(dialog).queryByRole('link')).toBeNull()
    }
  )

  it('clears the selection when the dialog is dismissed', async () => {
    const { onSelect } = setup({ kind: 'la', username: 'shop' })

    await userEvent.keyboard('{Escape}')

    await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(null))
  })
})
