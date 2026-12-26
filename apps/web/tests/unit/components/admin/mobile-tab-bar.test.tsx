import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'

const nav = vi.hoisted(() => ({ pathname: '/admin' }))

vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))
vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))

import { MobileTabBar } from '@/components/admin/mobile-tab-bar'
import { useAuth } from '@/components/admin/auth-context'
import { Permission, Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

function renderBar(role: Role, props: { disabled?: boolean } = {}) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  render(<MobileTabBar {...props} />)
  return within(screen.getByRole('navigation', { name: 'Admin' }))
}

function tabNames(bar: ReturnType<typeof renderBar>) {
  return bar.getAllByRole('link').map(link => link.textContent)
}

beforeEach(() => {
  nav.pathname = '/admin'
})

describe('MobileTabBar', () => {
  it('gives a plain user their own addresses, home and wallets instead of the admin tabs', () => {
    const bar = renderBar(Role.USER)

    expect(tabNames(bar)).toEqual(['Addresses', 'Home', 'Wallets'])
    expect(bar.getByRole('link', { name: 'Addresses' })).toHaveAttribute(
      'href',
      '/admin/addresses'
    )
    expect(bar.getByRole('link', { name: 'Wallets' })).toHaveAttribute(
      'href',
      '/admin/remote-wallets'
    )
  })

  it('leaves Settings out for an operator, who cannot read them', () => {
    const bar = renderBar(Role.OPERATOR)

    expect(tabNames(bar)).toEqual(
      expect.arrayContaining(['Home', 'Users', 'Cards'])
    )
    expect(bar.queryByRole('link', { name: 'Settings' })).toBeNull()
  })

  it('leaves out the Cards tab when the session may not read cards', () => {
    vi.mocked(useAuth).mockReturnValue({
      ...sessionOf(Role.OPERATOR),
      isAuthorized: permission => permission !== Permission.CARDS_READ
    })
    render(<MobileTabBar />)

    expect(screen.getByRole('link', { name: 'Users' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Cards' })).toBeNull()
  })

  it('shows Activity to an operator, who may read it', () => {
    const bar = renderBar(Role.OPERATOR)

    expect(bar.getByRole('link', { name: 'Activity' })).toBeInTheDocument()
  })

  it('shows every admin tab to an admin', () => {
    const bar = renderBar(Role.ADMIN)

    expect(tabNames(bar)).toEqual([
      'Home',
      'Users',
      'Cards',
      'Activity',
      'Settings'
    ])
    expect(bar.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/admin/settings'
    )
  })

  it('shows a viewer the read-only sections', () => {
    const bar = renderBar(Role.VIEWER)

    expect(tabNames(bar)).toEqual(
      expect.arrayContaining(['Home', 'Users', 'Cards', 'Activity'])
    )
  })

  it('keeps the Settings tab away from a viewer, like the sidebar does', () => {
    const bar = renderBar(Role.VIEWER)

    expect(bar.queryByRole('link', { name: 'Settings' })).toBeNull()
  })

  it('marks the tab of the section being viewed, and Home only on the dashboard itself', () => {
    nav.pathname = '/admin/users/abc'
    const bar = renderBar(Role.ADMIN)

    expect(bar.getByRole('link', { name: 'Users' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(bar.getByRole('link', { name: 'Home' })).not.toHaveAttribute(
      'aria-current'
    )
    expect(bar.getByRole('link', { name: 'Cards' })).not.toHaveAttribute(
      'aria-current'
    )
  })

  it('marks Home while on the dashboard', () => {
    const bar = renderBar(Role.ADMIN)

    expect(bar.getByRole('link', { name: 'Home' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('offers no way to navigate while the shell is disabled', () => {
    const bar = renderBar(Role.ADMIN, { disabled: true })

    expect(bar.queryAllByRole('link')).toHaveLength(0)
    const tabs = bar.getAllByRole('button')
    expect(tabs.map(tab => tab.textContent)).toEqual([
      'Home',
      'Users',
      'Cards',
      'Activity',
      'Settings'
    ])
    for (const tab of tabs) expect(tab).toBeDisabled()
  })
})
