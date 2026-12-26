import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteWalletBalance } from '@/lib/client/hooks/use-remote-wallets'

const state = vi.hoisted(() => ({
  balance: null as unknown as RemoteWalletBalance
}))

vi.mock('@/lib/client/hooks/use-remote-wallets', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/lib/client/hooks/use-remote-wallets')
  >()),
  useRemoteWallets: (filter?: { status?: string }) => ({
    data: filter?.status
      ? []
      : [
          {
            id: 'w1',
            name: 'My wallet',
            type: 'NWC',
            status: 'ACTIVE',
            isDefault: false,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z'
          }
        ],
    loading: false,
    error: null,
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

describe('RemoteWalletsPage balance', () => {
  beforeEach(() => {
    state.balance = { balanceSats: 0, reachable: true }
  })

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
