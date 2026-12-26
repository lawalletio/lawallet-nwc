import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/hooks/use-settings', () => ({ useSettings: vi.fn() }))

import { MaintenanceGate } from '@/components/admin/maintenance-gate'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings, type SettingsData } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

function renderGate(role: Role, data: SettingsData | null) {
  const session = sessionOf(role)
  vi.mocked(useAuth).mockReturnValue(session)
  vi.mocked(useSettings).mockReturnValue({ data, loading: false } as ReturnType<
    typeof useSettings
  >)
  render(
    <MaintenanceGate>
      <h2>Dashboard</h2>
    </MaintenanceGate>
  )
  return session
}

const ON: SettingsData = { maintenance_enabled: 'true' }

describe('MaintenanceGate', () => {
  it.each([
    ['maintenance is off', { maintenance_enabled: 'false' }],
    ['the setting was never saved', {}],
    ['settings have not loaded', null]
  ])('lets everyone through when %s', (_label, data) => {
    renderGate(Role.USER, data)

    expect(
      screen.getByRole('heading', { name: 'Dashboard' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/maintenance/i)).toBeNull()
  })

  it('keeps the dashboard open for an admin, with a reminder that everyone else is locked out', () => {
    renderGate(Role.ADMIN, ON)

    expect(
      screen.getByRole('heading', { name: 'Dashboard' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Non-admin users are\s+currently blocked/)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  it.each([Role.OPERATOR, Role.VIEWER, Role.USER])(
    'replaces the dashboard with the maintenance screen for a %s',
    role => {
      renderGate(role, ON)

      expect(screen.queryByRole('heading', { name: 'Dashboard' })).toBeNull()
      expect(screen.getByRole('alert')).toHaveTextContent('General maintenance')
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The platform is temporarily unavailable'
      )
    }
  )

  it('lets a locked-out user sign out from the maintenance screen', async () => {
    const user = userEvent.setup()
    const session = renderGate(Role.USER, ON)

    await user.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(session.logout).toHaveBeenCalledOnce()
  })
})
