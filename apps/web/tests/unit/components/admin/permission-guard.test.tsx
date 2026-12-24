import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))

import { PermissionGuard } from '@/components/admin/permission-guard'
import { useAuth } from '@/components/admin/auth-context'
import { Permission, Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

function renderGuard(role: Role | null, fallback?: React.ReactNode) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  return render(
    <main>
      <PermissionGuard permission={Permission.CARDS_WRITE} fallback={fallback}>
        <button>Create card</button>
      </PermissionGuard>
    </main>
  )
}

describe('PermissionGuard', () => {
  it('shows its content to a role that holds the permission', () => {
    renderGuard(Role.OPERATOR, <p>Read only</p>)

    expect(
      screen.getByRole('button', { name: 'Create card' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Read only')).toBeNull()
  })

  it('shows the fallback instead of the content to a role without the permission', () => {
    renderGuard(Role.VIEWER, <p>Read only</p>)

    expect(screen.queryByRole('button', { name: 'Create card' })).toBeNull()
    expect(screen.getByText('Read only')).toBeInTheDocument()
  })

  it('shows nothing when the permission is missing and no fallback is given', () => {
    renderGuard(Role.USER)

    expect(screen.getByRole('main')).toBeEmptyDOMElement()
  })

  it('hides the content while the session has no role yet', () => {
    renderGuard(null)

    expect(screen.queryByRole('button', { name: 'Create card' })).toBeNull()
  })
})
