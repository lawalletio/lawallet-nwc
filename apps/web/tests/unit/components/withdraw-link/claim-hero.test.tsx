import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ClaimHero } from '@/components/withdraw-link/claim-hero'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('ClaimHero', () => {
  it('shows the amount with thousands separators and the sender’s note in quotes', () => {
    render(
      <ClaimHero
        amountSats={1250000}
        description="For the pizza"
        remainingMs={null}
      />
    )

    expect(screen.getByText('Someone sent you sats')).toBeInTheDocument()
    expect(screen.getByText('1,250,000')).toBeInTheDocument()
    expect(screen.getByText('sats')).toBeInTheDocument()
    expect(screen.getByText('“For the pizza”')).toBeInTheDocument()
  })

  it('shows neither quotes nor a countdown when there is no note and the link is not claimable', () => {
    render(<ClaimHero amountSats={21} description={null} remainingMs={null} />)

    expect(screen.getByText('21')).toBeInTheDocument()
    expect(screen.queryByText(/“/)).toBeNull()
    expect(screen.queryByRole('timer')).toBeNull()
  })

  it.each([
    [2 * DAY + 5 * HOUR + 59 * MINUTE, 'Expires in 2d 5h'],
    [DAY, 'Expires in 1d 0h'],
    [3 * HOUR + 4 * MINUTE + 5 * SECOND, 'Expires in 3:04:05'],
    [HOUR, 'Expires in 1:00:00'],
    [59 * MINUTE + 59 * SECOND + 999, 'Expires in 59:59'],
    [61 * SECOND, 'Expires in 01:01'],
    [999, 'Expires in 00:00'],
    // A countdown that ran past zero never shows a negative time.
    [-5 * SECOND, 'Expires in 00:00']
  ])('formats %i ms left as "%s"', (remainingMs, text) => {
    render(
      <ClaimHero
        amountSats={1000}
        description={null}
        remainingMs={remainingMs}
      />
    )

    expect(screen.getByRole('timer')).toHaveTextContent(text)
  })
})
