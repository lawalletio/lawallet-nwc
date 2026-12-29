import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'

import { EmptyState } from '@/components/admin/empty-state'

describe('EmptyState', () => {
  it('shows its icon and the sentence explaining why the list is empty', () => {
    render(
      <EmptyState icon={<img alt="No cards" src="/empty.svg" />}>
        No cards have been paired yet.
      </EmptyState>
    )

    expect(
      screen.getByText('No cards have been paired yet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'No cards' })).toBeInTheDocument()
  })
})
