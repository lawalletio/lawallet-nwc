import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { DesignImage } from '@/components/admin/design-image'

const SRC = 'https://blossom.test/card.png'

describe('DesignImage', () => {
  it('says there is no image when the design has none', () => {
    render(<DesignImage src={null} alt="Halving card" />)

    expect(screen.getByText('No image')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('renders the design under its accessible name', () => {
    render(<DesignImage src={SRC} alt="Halving card" />)

    expect(screen.getByRole('img', { name: 'Halving card' })).toHaveAttribute(
      'src',
      SRC
    )
    expect(screen.queryByText('Failed to load image')).toBeNull()
  })

  it('replaces a broken image with a failure notice', () => {
    render(<DesignImage src={SRC} alt="Halving card" />)

    fireEvent.error(screen.getByRole('img', { name: 'Halving card' }))

    expect(screen.getByText('Failed to load image')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('tries again when a broken design gets a new image', () => {
    const { rerender } = render(<DesignImage src={SRC} alt="Halving card" />)
    fireEvent.error(screen.getByRole('img', { name: 'Halving card' }))

    rerender(
      <DesignImage src="https://blossom.test/fixed.png" alt="Halving card" />
    )

    expect(screen.queryByText('Failed to load image')).toBeNull()
    expect(screen.getByRole('img', { name: 'Halving card' })).toHaveAttribute(
      'src',
      'https://blossom.test/fixed.png'
    )
  })
})
