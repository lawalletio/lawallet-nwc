import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/remote-wallets',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))

import RemoteWalletsPage from '@/app/admin/remote-wallets/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

it('does not show a wallet that did not answer as empty', async () => {
  respond('get', '/api/settings', {})
  respond('get', '/api/remote-wallets', [
    {
      id: 'w1',
      name: 'Savings',
      type: 'NWC',
      status: 'ACTIVE',
      isDefault: false,
      createdAt: '2026-08-05T00:00:00.000Z'
    }
  ])
  respond('get', '/api/remote-wallets/w1/balance', {
    balanceSats: 0,
    reachable: false
  })
  render(<RemoteWalletsPage />)

  expect(await screen.findByText('Unavailable')).toBeInTheDocument()
})
