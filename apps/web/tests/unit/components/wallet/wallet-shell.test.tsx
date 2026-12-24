import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: 'loading' as 'loading' | 'unauthenticated' | 'authenticated',
  replace: vi.fn(),
  report: vi.fn(),
  syncCurrencyPrefs: vi.fn()
}))

vi.mock('next/navigation', () => {
  const router = { replace: mocks.replace, push: vi.fn(), prefetch: vi.fn() }
  return { useRouter: () => router }
})

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ status: mocks.status })
}))

vi.mock('@/components/pwa/first-load-progress', () => ({
  useFirstLoadProgress: () => ({ report: mocks.report })
}))

vi.mock('@/lib/client/hooks/use-sync-currency-prefs', () => ({
  useSyncCurrencyPrefs: mocks.syncCurrencyPrefs
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: null, loading: false, error: null })
}))

import { WalletShell } from '@/components/wallet/wallet-shell'

function renderShell() {
  return render(
    <WalletShell>
      <p>Wallet home</p>
    </WalletShell>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.status = 'loading'
})

describe('WalletShell', () => {
  it('holds the wallet behind the loading screen while the session is restored', () => {
    renderShell()

    expect(
      screen.getByRole('progressbar', { name: 'Loading…' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Wallet home')).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.report).not.toHaveBeenCalled()
  })

  it('sends a signed-out visitor to the wallet landing without mounting the wallet', () => {
    mocks.status = 'unauthenticated'

    renderShell()

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/landing')
    expect(screen.queryByText('Wallet home')).toBeNull()
  })

  it('shows the wallet to a signed-in user and reports the session as ready', () => {
    mocks.status = 'authenticated'

    renderShell()

    expect(screen.getByText('Wallet home')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.report).toHaveBeenCalledExactlyOnceWith('auth')
  })

  it('lets the wallet in as soon as the session finishes restoring', () => {
    const view = renderShell()
    mocks.status = 'authenticated'

    view.rerender(
      <WalletShell>
        <p>Wallet home</p>
      </WalletShell>
    )

    expect(screen.getByText('Wallet home')).toBeInTheDocument()
    expect(mocks.report).toHaveBeenCalledExactlyOnceWith('auth')
  })

  it('keeps the currency preferences in sync for every wallet screen', () => {
    mocks.status = 'authenticated'

    renderShell()

    expect(mocks.syncCurrencyPrefs).toHaveBeenCalled()
  })
})
