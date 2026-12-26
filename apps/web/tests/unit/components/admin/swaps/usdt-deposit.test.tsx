import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// While its encoder loads, the QR shows a status of its own; the one under
// test here is the deposit's.
vi.mock('@/components/ui/qr-code', () => ({ QRCodeSVG: () => null }))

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
