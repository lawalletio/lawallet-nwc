import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)

import WalletAuthLayout from '@/app/wallet/(auth)/layout'
import { rememberPendingActivation } from '@/lib/client/pending-activation'
import { Role } from '@/lib/auth/permissions'

const renderLayout = () =>
  render(
    <WalletAuthLayout>
      <h1>Log in to your wallet</h1>
    </WalletAuthLayout>
  )

const after = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms)
  })

beforeEach(() => {
  resetPage()
  window.localStorage.clear()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('wallet (auth) layout', () => {
  it('shows the login screen to a signed-out visitor and leaves them there', () => {
    signInAs(null, { status: 'unauthenticated' })
    renderLayout()

    expect(
      screen.getByRole('heading', { name: 'Log in to your wallet' })
    ).toBeInTheDocument()
    after(1000)
    expect(nav.router.replace).not.toHaveBeenCalled()
  })

  it('does not flash the login screen while the session is still being restored', () => {
    signInAs(null, { status: 'loading' })
    renderLayout()

    expect(screen.queryByRole('heading')).toBeNull()
    after(1000)
    expect(nav.router.replace).not.toHaveBeenCalled()
  })

  it('sends a signed-in visitor to the wallet, one tick later', () => {
    signInAs(Role.USER)
    renderLayout()

    after(99)
    expect(nav.router.replace).not.toHaveBeenCalled()
    after(1)
    expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith('/wallet')
  })

  it('sends them back to the card they were activating instead of the wallet home', () => {
    rememberPendingActivation('token/7')
    signInAs(Role.USER)
    renderLayout()

    after(100)
    expect(nav.router.replace).toHaveBeenCalledExactlyOnceWith(
      '/wallet/activate/token%2F7'
    )
  })

  it('stands down when the page that logged in has already navigated away', () => {
    signInAs(Role.USER)
    const { unmount } = renderLayout()

    after(50)
    unmount()
    after(1000)
    expect(nav.router.replace).not.toHaveBeenCalled()
  })
})
