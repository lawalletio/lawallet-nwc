import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { VerifiedBadge } from '@/components/shared/verified-badge'

describe('VerifiedBadge', () => {
  it('is announced as an image carrying the label it was given', () => {
    render(<VerifiedBadge label="Verified on lawallet.io" />)

    const badge = screen.getByRole('img', { name: 'Verified on lawallet.io' })
    expect(badge).toBeInTheDocument()
    // The tooltip on hover says the same thing as the screen reader.
    expect(badge).toContainElement(screen.getByTitle('Verified on lawallet.io'))
  })
})
