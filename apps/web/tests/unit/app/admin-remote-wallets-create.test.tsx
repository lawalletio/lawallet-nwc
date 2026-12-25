import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/remote-wallets',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))

import RemoteWalletsPage from '@/app/admin/remote-wallets/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('without any wallet', () => {
  const create = () =>
    screen.findByRole('button', { name: 'Create LNCurl wallet' })

  beforeEach(() => {
    vi.clearAllMocks()
    respond('get', '/api/settings', { lncurl_enabled: 'true' })
    respond('get', '/api/remote-wallets', [])
  })

  it('creates a disposable one and lists it', async () => {
    const creates = respond('post', '/api/remote-wallets/lncurl', { id: 'w1' })
    const user = userEvent.setup()
    render(<RemoteWalletsPage />)
    const button = await create()

    respond('get', '/api/remote-wallets', [
      {
        id: 'w1',
        name: 'Disposable',
        type: 'NWC',
        status: 'ACTIVE',
        isDefault: true,
        createdAt: '2026-08-05T00:00:00.000Z'
      }
    ])
    respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 1500 })
    await user.click(button)

    expect(
      await screen.findByRole('link', { name: 'Disposable' })
    ).toHaveAttribute('href', '/admin/remote-wallets/w1')
    expect(await screen.findByText('1,500')).toBeVisible()
    expect(creates).toHaveLength(1)
    expect(toast.success).toHaveBeenCalledOnce()
  })

  it('says why it could not be created, and lets it be tried again', async () => {
    respondError('post', '/api/remote-wallets/lncurl', 503, 'LNCurl is down')
    const user = userEvent.setup()
    render(<RemoteWalletsPage />)
    await user.click(await create())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('LNCurl is down')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(await create()).toBeEnabled()
  })

  it('does not offer it while the instance has it off', async () => {
    respond('get', '/api/settings', { lncurl_enabled: 'false' })
    render(<RemoteWalletsPage />)

    await screen.findByText('No wallets yet.')
    expect(
      screen.queryByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeNull()
  })
})
