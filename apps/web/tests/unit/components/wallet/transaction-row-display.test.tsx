import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TransactionRow } from '@/components/wallet/shared/transaction-row'
import { __resetActivityDetailStoreForTests } from '@/lib/client/activity-detail-store'
import type { NwcTransaction } from '@/lib/client/nwc/transactions'
import {
  rememberPaymentDestination,
  __resetPaymentDestinationsForTests
} from '@/lib/client/payment-destinations'

const HASH = 'b591a6d40bf420404a011733cfb7b190d62c65bf0bcda32b57b277d9ad9f146e'
const NOW = Date.parse('2026-08-10T12:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function tx(overrides: Partial<NwcTransaction> = {}): NwcTransaction {
  return {
    type: 'incoming',
    amountSats: 21000,
    feesPaidSats: 0,
    description: '',
    paymentHash: HASH,
    preimage: null,
    settledAt: NOW,
    createdAt: NOW,
    ...overrides
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  __resetActivityDetailStoreForTests()
  window.localStorage.clear()
  __resetPaymentDestinationsForTests()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TransactionRow · what a row says', () => {
  it('labels an incoming payment without a description as received, with a plus sign', () => {
    render(<TransactionRow tx={tx()} />)

    expect(screen.getByText('Received')).toBeInTheDocument()
    expect(screen.getByText('+21,000')).toBeInTheDocument()
    // Without a destination it is a plain row, not a link.
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('labels an outgoing payment without a description as sent, with a minus sign', () => {
    render(
      <TransactionRow
        tx={tx({ type: 'outgoing', amountSats: 1500 })}
        href="/wallet/activity/x"
      />
    )

    expect(screen.getByText('Sent')).toBeInTheDocument()
    expect(screen.getByText('−1,500')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Sent, −1,500 sats' })
    ).toBeInTheDocument()
  })

  it('falls back to the address when a remembered recipient has no name', () => {
    rememberPaymentDestination(HASH, {
      address: 'alice@example.com',
      name: null,
      avatarUrl: null,
      comment: null
    })
    render(
      <TransactionRow
        tx={tx({ type: 'outgoing', description: 'Invoice from alice' })}
      />
    )

    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.queryByText('Invoice from alice')).toBeNull()
    expect(screen.queryByText(/^“/)).toBeNull()
  })

  it('does not put a remembered recipient on a payment that came in', () => {
    rememberPaymentDestination(HASH, {
      address: 'alice@example.com',
      name: 'Alice',
      avatarUrl: null,
      comment: 'for lunch'
    })
    render(<TransactionRow tx={tx({ description: 'Refund' })} />)

    expect(screen.getByText('Refund')).toBeInTheDocument()
    expect(screen.queryByText('Alice')).toBeNull()
  })
})

describe('TransactionRow · when it happened', () => {
  it.each([
    ['a moment ago', 20_000, 'Just now'],
    ['5 minutes ago', 5 * MINUTE, '5m ago'],
    ['59 minutes ago', 59 * MINUTE, '59m ago'],
    ['3 hours ago', 3 * HOUR, '3h ago'],
    ['2 days ago', 2 * DAY, '2d ago'],
    // A clock that runs behind the wallet's must not show a negative age.
    ['in the future', -5 * MINUTE, 'Just now']
  ])('shows a payment from %s as "%s"', (_, age, label) => {
    render(<TransactionRow tx={tx({ settledAt: NOW - age })} />)

    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('shows the date of a payment older than a week', () => {
    const settledAt = NOW - 10 * DAY
    render(<TransactionRow tx={tx({ settledAt })} />)

    expect(
      screen.getByText(new Date(settledAt).toLocaleDateString('en'))
    ).toBeInTheDocument()
    expect(screen.queryByText(/ago$/)).toBeNull()
  })

  it('uses the creation time of a payment that has not settled', () => {
    render(
      <TransactionRow tx={tx({ settledAt: null, createdAt: NOW - 2 * HOUR })} />
    )

    expect(screen.getByText('2h ago')).toBeInTheDocument()
  })
})
