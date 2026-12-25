import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const push = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/hooks/use-settings', () => ({ useSettings: vi.fn() }))

import { SetupBanner } from '@/components/admin/setup-banner'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings, type SettingsData } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

function renderBanner(role: Role, data: SettingsData | null, loading = false) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  vi.mocked(useSettings).mockReturnValue({ data, loading } as ReturnType<
    typeof useSettings
  >)
  return render(<SetupBanner />)
}

beforeEach(() => {
  push.mockReset()
})

describe('SetupBanner', () => {
  it('tells an admin the domain still has to be configured and takes them to the fix', async () => {
    const user = userEvent.setup()
    renderBanner(Role.ADMIN, {})

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Domain configuration is required'
    )

    await user.click(screen.getByRole('button', { name: 'Fix domain' }))

    expect(push).toHaveBeenCalledWith(
      '/admin/settings?tab=infrastructure&domainSetup=open'
    )
  })

  it('keeps warning while the domain is set but not verified', () => {
    renderBanner(Role.ADMIN, {
      domain: 'example.com',
      domain_verified: 'false'
    })

    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('treats a blank domain as not configured', () => {
    renderBanner(Role.ADMIN, { domain: '   ', domain_verified: 'true' })

    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('goes away once the domain is set and verified', () => {
    renderBanner(Role.ADMIN, { domain: 'example.com', domain_verified: 'true' })

    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not flash before the settings have loaded', () => {
    renderBanner(Role.ADMIN, null, true)

    expect(screen.queryByRole('alert')).toBeNull()
  })

  // The banner only waits while the settings load: with a failed load it has no
  // domain to look at and reads that as "not configured".
  it.fails('does not claim the domain is missing when settings fail', () => {
    renderBanner(Role.ADMIN, null)

    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([Role.OPERATOR, Role.VIEWER, Role.USER])(
    'is not shown to a %s, who cannot fix the domain',
    role => {
      renderBanner(role, {})

      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Fix domain' })).toBeNull()
    }
  )
})
