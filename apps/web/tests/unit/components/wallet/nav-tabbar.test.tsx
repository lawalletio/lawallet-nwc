import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const pathname = vi.hoisted(() => ({ value: '/wallet/settings/language' }))

vi.mock('next/navigation', () => ({
  usePathname: () => pathname.value
}))

import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'

describe('NavTabbar', () => {
  it('is Home · scan · Settings by default, marking the current tab', () => {
    render(<NavTabbar />)

    const nav = screen.getByRole('navigation', { name: 'Wallet actions' })
    expect(nav).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute(
      'href',
      '/wallet'
    )
    expect(screen.getByRole('link', { name: 'Scan QR' })).toHaveAttribute(
      'href',
      '/wallet/scan'
    )
    const settings = screen.getByRole('link', { name: 'Settings' })
    expect(settings).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute(
      'aria-current'
    )
  })

  it('swaps the tabs for Receive · scan · Send on home', () => {
    const onReceive = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    )
    render(
      <NavTabbar
        homeActions={{
          receive: {
            href: '/wallet/receive',
            label: 'Receive',
            loading: true,
            onClick: onReceive
          },
          send: { href: '/wallet/send', label: 'Send', disabled: true }
        }}
      />
    )

    expect(screen.queryByRole('link', { name: 'Home' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Scan QR' })).toBeInTheDocument()

    const receive = screen.getByRole('link', { name: 'Receive' })
    expect(receive).toHaveAttribute('href', '/wallet/receive')
    expect(receive).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(receive)
    expect(onReceive).toHaveBeenCalledTimes(1)

    // No wallet to spend from: Send is a disabled button, not a link.
    expect(screen.queryByRole('link', { name: 'Send' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })
})
