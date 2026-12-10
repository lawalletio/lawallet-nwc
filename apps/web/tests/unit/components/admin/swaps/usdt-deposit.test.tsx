import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { UsdtDeposit } from '@/components/admin/swaps/onchain-pay'

const ADDR = '0x' + 'a1b2c3d4e5'.repeat(4)
const tx = (amountUsdt: number) => ({
  hash: '0xt',
  amountUsdt,
  confirmations: 3,
  explorerUrl: 'https://polygonscan.com/tx/0xt'
})

const renderDeposit = (t: ReturnType<typeof tx> | null) =>
  render(
    <UsdtDeposit address={ADDR} amountUsdt={29.3} network="polygon" tx={t} />
  )

describe('UsdtDeposit live status', () => {
  it('watches the network until a transfer lands', () => {
    renderDeposit(null)
    expect(screen.getByRole('status')).toHaveTextContent(
      'Watching Polygon for your deposit…'
    )
  })

  it('shows the transfer and waits for Wapu once the full amount is in', () => {
    renderDeposit(tx(29.3))
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('29.3 USDT received · 3 confirmations')
    expect(status).toHaveTextContent('Waiting for Wapu to confirm it…')
    expect(
      screen.getByRole('link', { name: /View transaction/ })
    ).toHaveAttribute('href', 'https://polygonscan.com/tx/0xt')
  })

  it('asks for the rest of a short deposit', () => {
    renderDeposit(tx(20.1))
    expect(screen.getByRole('status')).toHaveTextContent(
      '9.2 USDT short — send the rest to the same address.'
    )
  })
})
