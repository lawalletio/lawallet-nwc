import { describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NwcTransaction } from '@/lib/client/nwc'

// happy-dom lays nothing out, so a responsive chart measures 0×0 and draws
// nothing. Give it the size it would have on the wallet page.
vi.mock('recharts', async original => {
  const actual = await original<typeof import('recharts')>()
  const { cloneElement } = await import('react')
  return {
    ...actual,
    ResponsiveContainer: ({
      children
    }: {
      children: React.ReactElement<{ width?: number; height?: number }>
    }) => cloneElement(children, { width: 600, height: 220 })
  }
})

import { WalletBalanceChart } from '@/components/admin/remote-wallet/balance-chart'

const EMPTY = 'Not enough history yet to chart balance.'
const DAY = 86_400_000

function tx(
  type: NwcTransaction['type'],
  amountSats: number,
  daysAgo: number | null,
  feesPaidSats = 0
): NwcTransaction {
  const at = daysAgo === null ? null : Date.now() - daysAgo * DAY
  return {
    type,
    amountSats,
    feesPaidSats,
    description: '',
    paymentHash: `hash-${type}-${amountSats}-${daysAgo}`,
    preimage: null,
    settledAt: at,
    createdAt: at ?? Date.now()
  }
}

const sats = (n: number) => `${n.toLocaleString()} sats`

/**
 * Reads the plotted balances left to right the way a keyboard user does:
 * focus the chart, then step through its points with the arrow key. Each
 * step shows that point's balance in the tooltip.
 */
async function plottedBalances(points: number) {
  const user = userEvent.setup()
  const chart = screen.getByRole('application')
  act(() => chart.focus())
  const balances: string[] = []
  for (let i = 0; i < points; i++) {
    balances.push(screen.getByText(/ sats$/).textContent as string)
    await user.keyboard('{ArrowRight}')
  }
  return balances
}

describe('WalletBalanceChart', () => {
  it('says there is not enough history while the balance is unknown', () => {
    render(
      <WalletBalanceChart
        transactions={[tx('incoming', 500, 1)]}
        currentBalanceSats={null}
      />
    )

    expect(screen.getByText(EMPTY)).toBeInTheDocument()
    expect(screen.queryByRole('application')).toBeNull()
  })

  it('says there is not enough history for a wallet that never transacted', () => {
    render(<WalletBalanceChart transactions={[]} currentBalanceSats={2100} />)

    expect(screen.getByText(EMPTY)).toBeInTheDocument()
  })

  it('does not chart payments that have not settled', () => {
    render(
      <WalletBalanceChart
        transactions={[tx('incoming', 500, null), tx('outgoing', 100, null)]}
        currentBalanceSats={2100}
      />
    )

    expect(screen.getByText(EMPTY)).toBeInTheDocument()
  })

  it('walks the balance back through the settled payments, oldest first', async () => {
    render(
      <WalletBalanceChart
        // Given newest first, as the wallet returns them.
        transactions={[
          tx('incoming', 2000, 1),
          tx('incoming', 3000, 2),
          tx('incoming', 4000, 3)
        ]}
        currentBalanceSats={10_000}
      />
    )

    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(await plottedBalances(4)).toEqual([
      sats(5000),
      sats(8000),
      sats(10_000),
      sats(10_000)
    ])
  })

  it('orders payments by settlement time whatever order they arrive in', async () => {
    render(
      <WalletBalanceChart
        transactions={[
          tx('incoming', 4000, 3),
          tx('incoming', 2000, 1),
          tx('incoming', 3000, 2)
        ]}
        currentBalanceSats={10_000}
      />
    )

    expect(await plottedBalances(3)).toEqual([
      sats(5000),
      sats(8000),
      sats(10_000)
    ])
  })

  it('adds back the amount and the fee of an outgoing payment', async () => {
    render(
      <WalletBalanceChart
        transactions={[tx('outgoing', 3900, 1, 100), tx('incoming', 5000, 2)]}
        currentBalanceSats={1000}
      />
    )

    // 1,000 now, after paying 3,900 + 100 in fees: it held 5,000 before.
    expect(await plottedBalances(2)).toEqual([sats(5000), sats(1000)])
  })

  it('leaves unsettled payments out of a chart that has settled history', async () => {
    render(
      <WalletBalanceChart
        transactions={[
          tx('incoming', 900, null),
          tx('incoming', 2000, 1),
          tx('incoming', 3000, 2)
        ]}
        currentBalanceSats={10_000}
      />
    )

    expect(await plottedBalances(3)).toEqual([
      sats(8000),
      sats(10_000),
      sats(10_000)
    ])
  })

  it('stops instead of plotting a negative balance when the history window is incomplete', async () => {
    render(
      <WalletBalanceChart
        transactions={[
          tx('incoming', 30, 1),
          tx('incoming', 50, 2),
          // The wallet spent these 5,000 sats outside the window we hold:
          // undoing this receipt would mean it once held −4,980.
          tx('incoming', 5000, 3),
          tx('outgoing', 10, 4)
        ]}
        currentBalanceSats={100}
      />
    )

    expect(await plottedBalances(4)).toEqual([
      sats(20),
      sats(70),
      sats(100),
      sats(100)
    ])
    expect(screen.queryByText(/^-/)).toBeNull()
  })

  it('abbreviates thousands on the balance axis', () => {
    render(
      <WalletBalanceChart
        transactions={[tx('incoming', 4000, 2), tx('incoming', 8000, 1)]}
        currentBalanceSats={12_000}
      />
    )

    expect(screen.getByText('12k')).toBeInTheDocument()
    expect(screen.queryByText('12000')).toBeNull()
  })
})
