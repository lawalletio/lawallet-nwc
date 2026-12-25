import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)

// The emulator loads the cards as soon as it mounts, and their keys on use.
const mounted = vi.hoisted(() => ({ emulator: 0 }))
vi.mock('@/components/admin/emulator/card-emulator', () => ({
  CardEmulator: () => {
    mounted.emulator++
    return <h1>Card emulator</h1>
  }
}))

import EmulatorPage from '@/app/admin/emulator/page'
import { Role } from '@/lib/auth/permissions'

beforeEach(() => {
  resetPage()
  mounted.emulator = 0
})

describe('/admin/emulator', () => {
  it('opens the emulator for an admin', () => {
    signInAs(Role.ADMIN)
    render(<EmulatorPage />)

    expect(
      screen.getByRole('heading', { name: 'Card emulator' })
    ).toBeInTheDocument()
  })

  it.each([Role.OPERATOR, Role.VIEWER, Role.USER])(
    'tells a %s it is for admins only and never mounts the emulator',
    role => {
      signInAs(role)
      render(<EmulatorPage />)

      expect(
        screen.getByText('The card emulator is available to admins only.')
      ).toBeInTheDocument()
      expect(mounted.emulator).toBe(0)
    }
  )

  it('shows neither the emulator nor the refusal while the session is still loading', () => {
    signInAs(null, { status: 'loading' })
    render(<EmulatorPage />)

    expect(mounted.emulator).toBe(0)
    expect(screen.queryByText(/admins only/)).toBeNull()
  })
})
