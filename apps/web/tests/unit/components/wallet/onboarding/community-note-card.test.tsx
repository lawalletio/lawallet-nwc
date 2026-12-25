import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { community_name: 'Sats Club' }, loading: false })
}))

import { CommunityNoteCard } from '@/components/wallet/onboarding/community-note-card'

describe('CommunityNoteCard', () => {
  it('tells a new member what self-custody means before they enter', () => {
    render(<CommunityNoteCard />)

    expect(screen.getByRole('heading', { name: 'You’re in.' })).toBeVisible()
    expect(screen.getByText('A few things to know')).toBeInTheDocument()
    expect(
      screen.getAllByRole('listitem').map(item => item.textContent)
    ).toEqual([
      'Your private key never leaves this device.',
      'You can claim a free Lightning address inside the wallet.',
      'Send and receive in sats without a custodian.'
    ])
  })

  it('leads to the wallet home as its only action', () => {
    render(<CommunityNoteCard />)

    expect(screen.getByRole('link', { name: 'Enter wallet' })).toHaveAttribute(
      'href',
      '/wallet'
    )
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
