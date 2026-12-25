import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { respond } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
// What surrounds the page has its own tests: here, when it is there.
vi.mock('@/components/admin/admin-sidebar', () => ({
  AdminSidebar: ({ disabled }: { disabled: boolean }) => (
    <nav aria-label="Sidebar">{disabled ? 'Disabled' : 'Enabled'}</nav>
  )
}))
vi.mock('@/components/admin/mobile-tab-bar', () => ({
  MobileTabBar: () => null
}))
vi.mock('@/components/admin/maintenance-gate', () => ({
  MaintenanceGate: ({ children }: { children: React.ReactNode }) => children
}))
vi.mock('@/components/admin/setup-banner', () => ({ SetupBanner: () => null }))
vi.mock('@/components/wallet/home/nip05-claim-dialog', () => ({
  Nip05ClaimDialog: () => null
}))
vi.mock('@/lib/client/hooks/use-sse', () => ({ useSSEConnected: () => true }))
vi.mock('@/components/admin/login-modal', () => ({
  LoginModal: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) => (
    <button onClick={() => onOpenChange(false)}>Close sign-in</button>
  )
}))

import { AdminLayoutShell } from '@/components/admin/admin-layout-shell'
import { Role } from '@/lib/auth/permissions'

const HEALTH = '/api/health'
const mount = () => {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(
    <AdminLayoutShell>
      <input aria-label="A form of the page" />
    </AdminLayoutShell>
  )
  return user
}
const page = () => screen.queryByLabelText('A form of the page')
const sidebar = () => screen.queryByRole('navigation', { name: 'Sidebar' })

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  resetPage()
})
afterEach(() => vi.useRealTimers())

describe('AdminLayoutShell', () => {
  it('asks a visitor to sign in instead of showing the page, and leads home from there', async () => {
    const reads = respond('get', HEALTH, { database: 'up' })
    signInAs(null, { status: 'unauthenticated' })
    const user = mount()

    await user.click(
      await screen.findByRole('button', { name: 'Close sign-in' })
    )
    expect(nav.router.push).toHaveBeenCalledWith('/')
    expect(page()).toBeNull()
    expect(reads).toHaveLength(0)
  })

  it('shows neither the page nor the sign-in while the session is read', () => {
    signInAs(null, { status: 'loading' })
    mount()

    expect(page()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close sign-in' })).toBeNull()
  })

  it('lets the link of an email in without a session or a sidebar', () => {
    nav.pathname = '/admin/auth/email'
    signInAs(null, { status: 'unauthenticated' })
    mount()

    expect(page()).toBeInTheDocument()
    expect(sidebar()).toBeNull()
  })

  it('warns that the database is down without losing what was typed, until a retry works', async () => {
    let down = true
    respond('get', HEALTH, () =>
      down
        ? { database: 'down', message: 'No database', detail: 'refused' }
        : { database: 'up' }
    )
    signInAs(Role.ADMIN)
    const user = mount()
    await user.type(page()!, 'half a form')
    // One failed look is not an outage yet.
    expect(screen.queryByText('Database unavailable')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(3_100))
    expect(await screen.findByText('Database unavailable')).toBeVisible()
    expect(screen.getByText(/^No database: refused\./)).toBeVisible()
    expect(sidebar()).toHaveTextContent('Disabled')
    expect(page()).toHaveValue('half a form')

    down = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await vi.waitFor(() =>
      expect(screen.queryByText('Database unavailable')).toBeNull()
    )
    expect(sidebar()).toHaveTextContent('Enabled')
  })
})
