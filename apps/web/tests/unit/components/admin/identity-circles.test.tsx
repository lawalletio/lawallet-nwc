import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/nostr-profile', () => ({ useNostrProfile: vi.fn() }))
vi.mock('@/lib/client/nip05-claim-status', () => ({
  useVerifiedNip05: vi.fn()
}))
vi.mock('@/lib/client/hooks/use-settings', () => ({ useSettings: vi.fn() }))

import { IdentityCircles } from '@/components/admin/identity-circles'
import { useAuth } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { useVerifiedNip05 } from '@/lib/client/nip05-claim-status'
import { useSettings, type SettingsData } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { sessionOf, SESSION_PUBKEY } from '@/tests/helpers/admin-session'

function setup({
  pubkey = SESSION_PUBKEY as string | null,
  verified = null as string | null,
  settings = {} as SettingsData
} = {}) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(Role.USER, { pubkey }))
  vi.mocked(useNostrProfile).mockReturnValue({
    profile: null,
    loading: false
  } as ReturnType<typeof useNostrProfile>)
  vi.mocked(useVerifiedNip05).mockReturnValue(verified)
  vi.mocked(useSettings).mockReturnValue({
    data: settings,
    loading: false
  } as ReturnType<typeof useSettings>)
  return render(<IdentityCircles />)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('IdentityCircles', () => {
  it("links the avatar to the signed-in user's profile and the isotype to the community page", () => {
    setup()

    expect(
      screen.getByRole('link', { name: 'View my profile' })
    ).toHaveAttribute('href', `/admin/users/${SESSION_PUBKEY}`)
    const community = screen.getByRole('link', {
      name: 'About this community'
    })
    expect(community).toHaveAttribute('href', '/admin/community')
    expect(
      screen.getByRole('img', { name: 'Community isotypo' })
    ).toBeInTheDocument()
  })

  it('has no profile to link to before a pubkey is known', () => {
    setup({ pubkey: null })

    expect(screen.queryByRole('link', { name: 'View my profile' })).toBeNull()
    expect(
      screen.getByRole('link', { name: 'About this community' })
    ).toBeInTheDocument()
  })

  it('marks the avatar as verified with the address it is verified as', () => {
    setup({ verified: 'alice@example.com' })

    expect(
      screen.getByRole('img', { name: 'Verified as alice@example.com' })
    ).toBeInTheDocument()
  })

  it('shows no verified mark for an unverified account', () => {
    setup()

    expect(screen.queryByRole('img', { name: /Verified as/ })).toBeNull()
  })

  it("shows the community's own isotype once one is uploaded", () => {
    const uploaded = 'https://cdn.example.com/community-iso.png'
    setup({ settings: { isotypo_url: uploaded } })

    expect(
      decodeURIComponent(
        screen
          .getByRole('img', { name: 'Community isotypo' })
          .getAttribute('src')!
      )
    ).toContain(uploaded)
  })

  it('falls back to the LaWallet isotype when none is uploaded', () => {
    setup()

    expect(
      decodeURIComponent(
        screen
          .getByRole('img', { name: 'Community isotypo' })
          .getAttribute('src')!
      )
    ).toContain('/logos/lawallet-isotypo.svg')
  })
})
