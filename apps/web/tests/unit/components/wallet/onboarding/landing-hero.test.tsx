import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  settings: undefined as
    | { community_name?: string; isotypo_url?: string; logotype_url?: string }
    | undefined
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: mocks.settings, loading: false })
}))

import { LandingHero } from '@/components/wallet/onboarding/landing-hero'

beforeEach(() => {
  mocks.settings = { community_name: 'Sats Club' }
})

describe('LandingHero', () => {
  it('offers sign-up first and log-in second', () => {
    render(<LandingHero />)

    expect(
      screen.getByRole('heading', { name: 'Your keys. Your sats.' })
    ).toBeInTheDocument()
    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual([
      'Create account',
      'Log in'
    ])
    expect(
      screen.getByRole('link', { name: 'Create account' })
    ).toHaveAttribute('href', '/wallet/signup')
    expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute(
      'href',
      '/wallet/login'
    )
    // A landing has nowhere to go back to.
    expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull()
  })

  it('greets visitors with the community name', () => {
    render(<LandingHero />)
    expect(screen.getByText('Sats Club')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Sats Club' })).toBeInTheDocument()
  })

  it('falls back to LaWallet for an unnamed community', () => {
    mocks.settings = { community_name: '  ' }
    render(<LandingHero />)
    expect(screen.getByText('LaWallet')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'LaWallet' })).toBeInTheDocument()
  })

  it('shows the community mark with its name when only an isotype was uploaded', () => {
    mocks.settings = {
      community_name: 'Sats Club',
      isotypo_url: 'https://cdn.example/iso.png'
    }
    const { container } = render(<LandingHero />)

    expect(
      container.querySelector('img[src="https://cdn.example/iso.png"]')
    ).not.toBeNull()
    // The LaWallet wordmark would misname the community: it is not drawn.
    expect(screen.queryByRole('img', { name: 'Sats Club' })).toBeNull()
    expect(screen.getAllByText('Sats Club')).toHaveLength(2)
  })
})
