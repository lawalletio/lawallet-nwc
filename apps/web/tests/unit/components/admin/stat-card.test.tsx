import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'

import { StatCard } from '@/components/admin/stat-card'

describe('StatCard', () => {
  it('shows the stat with its prefix, unit and secondary figure', () => {
    render(
      <StatCard
        title="Volume"
        value="1,250"
        prefix="$"
        unit="sats"
        secondary="≈ 0.80 USD"
        description="Paid invoices this month"
      />
    )

    expect(screen.getByText('Volume')).toBeInTheDocument()
    expect(screen.getByText('1,250')).toBeInTheDocument()
    expect(screen.getByText('$')).toBeInTheDocument()
    expect(screen.getByText('sats')).toBeInTheDocument()
    expect(screen.getByText('≈ 0.80 USD')).toBeInTheDocument()
    expect(screen.getByText('Paid invoices this month')).toBeInTheDocument()
  })

  it('shows zero as a value, not as missing data', () => {
    render(<StatCard title="Cards" value={0} />)

    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.queryByText('—')).toBeNull()
  })

  it('shows a dash when the value is not known', () => {
    render(<StatCard title="Cards" value={undefined} />)

    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('holds back the value and its unit while loading', () => {
    render(<StatCard title="Cards" value={42} unit="sats" prefix="$" loading />)

    expect(screen.getByText('Cards')).toBeInTheDocument()
    expect(screen.queryByText('42')).toBeNull()
    expect(screen.queryByText('sats')).toBeNull()
    expect(screen.queryByText('$')).toBeNull()
  })

  it('links the whole card to the page behind the stat', () => {
    render(<StatCard title="Total users" value={7} href="/admin/users" />)

    const link = screen.getByRole('link', { name: /Total users/ })
    expect(link).toHaveAttribute('href', '/admin/users')
    expect(link).toHaveTextContent('7')
  })

  it('is not a link without a destination', () => {
    render(<StatCard title="Total users" value={7} />)

    expect(screen.queryByRole('link')).toBeNull()
  })

  it('shows its badge', () => {
    render(
      <StatCard
        title="Listener"
        value="Online"
        badge={{ label: 'Live', variant: 'success' }}
        href="/admin/listener"
      />
    )

    expect(screen.getByText('Live')).toBeInTheDocument()
  })

  it('carries the short title for narrow screens next to the full one', () => {
    render(
      <StatCard title="Lightning addresses" titleMobile="Addresses" value={3} />
    )

    expect(screen.getByText('Lightning addresses')).toBeInTheDocument()
    expect(screen.getByText('Addresses')).toBeInTheDocument()
  })
})
