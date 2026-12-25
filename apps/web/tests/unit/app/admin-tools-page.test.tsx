import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

import ToolsPage from '@/app/admin/tools/page'
import { Role } from '@/lib/auth/permissions'

beforeEach(() => {
  resetPage()
})

describe('/admin/tools', () => {
  it('offers an admin both the polls and the invoice lookup', () => {
    signInAs(Role.ADMIN)
    render(<ToolsPage />)

    expect(screen.getByRole('link', { name: /^Polls/ })).toHaveAttribute(
      'href',
      '/admin/tools/polls'
    )
    expect(
      screen.getByRole('link', { name: /^Lightning invoice lookup/ })
    ).toHaveAttribute('href', '/admin/tools/invoice-lookup')
  })

  it.each([Role.OPERATOR, Role.VIEWER])(
    'does not offer the admin-only polls to a %s',
    role => {
      signInAs(role)
      render(<ToolsPage />)

      expect(screen.queryByRole('link', { name: /^Polls/ })).toBeNull()
      expect(
        screen.getByRole('link', { name: /^Lightning invoice lookup/ })
      ).toBeInTheDocument()
    }
  )
})
