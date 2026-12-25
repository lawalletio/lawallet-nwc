import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  canSend,
  isSpent,
  VoucherStatusBadge
} from '@/components/admin/vouchers/voucher-status-badge'
import type { VoucherStatus } from '@/lib/client/hooks/use-vouchers'

const REFRESH_URL = 'https://coupons.example/refresh'

describe('VoucherStatusBadge', () => {
  it.each([
    ['MINTED', 'Available'],
    ['TRANSFER_PENDING', 'Sending…'],
    ['TRANSFERRED', 'Sent'],
    ['CLAIMED', 'Redeemed'],
    ['EXPIRED', 'Expired'],
    ['VOIDED', 'Voided']
  ] as const)('names a %s voucher "%s"', (status, label) => {
    render(<VoucherStatusBadge status={status} />)

    expect(screen.getByText(label)).toBeInTheDocument()
  })
})

describe('isSpent', () => {
  it('counts only an available voucher as unspent', () => {
    const statuses: VoucherStatus[] = [
      'MINTED',
      'TRANSFER_PENDING',
      'TRANSFERRED',
      'CLAIMED',
      'EXPIRED',
      'VOIDED'
    ]

    expect(statuses.filter(status => !isSpent(status))).toEqual(['MINTED'])
  })
})

describe('canSend', () => {
  it('allows sending an available voucher whose service supports transfers', () => {
    expect(canSend({ status: 'MINTED', refreshUrl: REFRESH_URL })).toBe(true)
  })

  it('refuses a voucher whose service has no transfer endpoint', () => {
    expect(canSend({ status: 'MINTED', refreshUrl: null })).toBe(false)
  })

  it.each([
    'TRANSFER_PENDING',
    'TRANSFERRED',
    'CLAIMED',
    'EXPIRED',
    'VOIDED'
  ] as const)('refuses a second send of a %s voucher', status => {
    expect(canSend({ status, refreshUrl: REFRESH_URL })).toBe(false)
  })
})
