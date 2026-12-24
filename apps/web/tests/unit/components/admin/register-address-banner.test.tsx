import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const push = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))

import { RegisterAddressBanner } from '@/components/admin/register-address-banner'
import { useAuth } from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

const HEADING = 'Claim your first Lightning address'

function renderBanner(role: Role, lightningAddress: string | null = null) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  return render(<RegisterAddressBanner lightningAddress={lightningAddress} />)
}

beforeEach(() => {
  push.mockReset()
})

describe('RegisterAddressBanner', () => {
  it('nudges an admin without an address to register one', async () => {
    const user = userEvent.setup()
    renderBanner(Role.ADMIN)

    expect(screen.getByRole('heading', { name: HEADING })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Register now' }))

    expect(push).toHaveBeenCalledWith('/admin/addresses/register')
  })

  it('goes away when dismissed, without navigating', async () => {
    const user = userEvent.setup()
    renderBanner(Role.ADMIN)

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(screen.queryByRole('heading', { name: HEADING })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Register now' })).toBeNull()
    expect(push).not.toHaveBeenCalled()
  })

  it('is not shown once the admin has an address', () => {
    renderBanner(Role.ADMIN, 'alice@example.com')

    expect(screen.queryByRole('heading', { name: HEADING })).toBeNull()
  })

  it.each([Role.OPERATOR, Role.VIEWER, Role.USER])(
    'is not shown to a %s',
    role => {
      renderBanner(role)

      expect(screen.queryByRole('heading', { name: HEADING })).toBeNull()
    }
  )
})
