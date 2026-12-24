import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const profile = vi.hoisted(() => ({
  current: null as {
    name?: string
    displayName?: string
    nip05?: string
  } | null
}))

vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: profile.current, loading: false })
}))

import { NpubIdentity } from '@/components/admin/vouchers/npub-identity'
import { truncateNpub } from '@/lib/client/format'

const PUBKEY = 'a'.repeat(64)

beforeEach(() => {
  profile.current = null
})

describe('NpubIdentity', () => {
  it('shows the key itself as the name when the relays know nothing about it', () => {
    render(<NpubIdentity pubkey={PUBKEY} role="Merchant" />)

    expect(screen.getByText('Merchant')).toBeInTheDocument()
    expect(screen.getByText(truncateNpub(PUBKEY))).toBeInTheDocument()
    expect(screen.getByText(truncateNpub(PUBKEY, 10))).toBeInTheDocument()
    expect(screen.queryByLabelText(/Verified as/)).toBeNull()
  })

  it('prefers the display name and keeps the key visible underneath', () => {
    profile.current = { name: 'cafe', displayName: 'Café Satoshi' }
    render(<NpubIdentity pubkey={PUBKEY} role="Merchant" />)

    expect(screen.getByText('Café Satoshi')).toBeInTheDocument()
    expect(screen.queryByText('cafe')).toBeNull()
    expect(screen.getByText(truncateNpub(PUBKEY, 10))).toBeInTheDocument()
  })

  it('falls back to the profile name when there is no display name', () => {
    profile.current = { name: 'cafe' }
    render(<NpubIdentity pubkey={PUBKEY} role="Service" />)

    expect(screen.getByText('cafe')).toBeInTheDocument()
  })

  it('marks an identity verified with the NIP-05 name it was verified as', () => {
    profile.current = { name: 'cafe', nip05: 'cafe@satoshi.example' }
    render(<NpubIdentity pubkey={PUBKEY} role="Merchant" />)

    expect(
      screen.getByLabelText('Verified as cafe@satoshi.example')
    ).toBeInTheDocument()
  })

  it('offers the full key to copy, named after the role', () => {
    render(<NpubIdentity pubkey={PUBKEY} role="Service" />)

    expect(
      screen.getByRole('button', { name: 'Copy service npub' })
    ).toBeInTheDocument()
  })
})
