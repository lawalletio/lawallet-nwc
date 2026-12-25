import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { WithdrawLinkStatusBadge } from '@/components/admin/withdraw-links/withdraw-link-status-badge'

describe('WithdrawLinkStatusBadge', () => {
  it.each([
    ['ACTIVE', 'Live'],
    // A claim in progress is being paid: neither claimed nor claimable.
    ['PENDING', 'Paying'],
    ['PAID', 'Claimed'],
    ['EXPIRED', 'Expired'],
    ['REVOKED', 'Reclaimed']
  ] as const)('names a %s link "%s"', (status, label) => {
    render(<WithdrawLinkStatusBadge status={status} />)

    expect(screen.getByText(label)).toBeInTheDocument()
  })
})
