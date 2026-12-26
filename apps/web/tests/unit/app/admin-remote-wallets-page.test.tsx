import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteWalletBalance } from '@/lib/client/hooks/use-remote-wallets'

const state = vi.hoisted(() => ({
  balance: null as unknown as RemoteWalletBalance,
  wallets: undefined as object[] | undefined,
  error: null as Error | null
}))
const wallet = {
  id: 'w1',
  name: 'My wallet',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
}

vi.mock('@/lib/client/hooks/use-remote-wallets', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/lib/client/hooks/use-remote-wallets')
  >()),
  useRemoteWallets: (filter?: { status?: string }) => ({
    data: filter?.status ? [] : state.wallets,
    loading: false,
    error: filter?.status ? null : state.error,
    refetch: vi.fn()
  }),
  useRemoteWalletBalance: () => ({
    data: state.balance,
    loading: false,
    error: null
  })
}))
vi.mock('@/components/admin/admin-topbar', () => ({
  AdminTopbar: () => null
}))
vi.mock('@/components/admin/create-remote-wallet-dialog', () => ({
  CreateRemoteWalletDialog: () => null
}))
vi.mock('@/components/admin/remote-wallet-row-actions', () => ({
  RemoteWalletRowActions: () => null
}))
vi.mock('@/components/admin/archived-wallets-section', () => ({
  ArchivedWalletsSection: () => null
}))

import RemoteWalletsPage from '@/app/admin/remote-wallets/page'

beforeEach(() => {
  state.balance = { balanceSats: 0, reachable: true }
  state.wallets = [wallet]
  state.error = null
})

describe('RemoteWalletsPage list', () => {
  it('keeps the wallets when a later read fails, and says so', () => {
    state.error = new Error('database unavailable')
    render(<RemoteWalletsPage />)
    expect(screen.getAllByText('My wallet').length).toBeGreaterThan(0)
    expect(screen.getByText(/the last ones that loaded/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it.each([[undefined], [[]]])(
    'does not say there are no wallets when the read failed (%j)',
    wallets => {
      state.wallets = wallets
      state.error = new Error('database unavailable')
      render(<RemoteWalletsPage />)
      expect(screen.getByText('Couldn’t load your wallets')).toBeInTheDocument()
      expect(screen.queryByText('No wallets yet.')).toBeNull()
    }
  )
})

describe('RemoteWalletsPage balance', () => {
  it('shows the balance of a wallet that answered', () => {
    render(<RemoteWalletsPage />)
    expect(screen.getAllByText('sats').length).toBeGreaterThan(0)
  })

  it.each([
    ['relay_unresolved', 'Relay not found'],
    ['relay_refused', 'Relay refused'],
    [undefined, 'Unreachable']
  ] as const)(
    'says why there is none (%s), instead of 0 sats',
    (reason, text) => {
      state.balance = { balanceSats: 0, reachable: false, reason }
      render(<RemoteWalletsPage />)
      expect(screen.getAllByText(text).length).toBeGreaterThan(0)
      expect(screen.queryByText('sats')).toBeNull()
    }
  )
})
