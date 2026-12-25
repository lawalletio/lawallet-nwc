import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  BankAccountCard,
  PhaseBadge,
  RailBadge,
  formatArs,
  formatPayin,
  formatRate,
  formatSatRate,
  formatSwapRate,
  ownerDocument,
  railLabel
} from '@/components/admin/swaps/swap-shared'
import { ACCOUNT, CBU } from '@/tests/helpers/swap-ui-fixtures'

describe('swap amounts as the user reads them', () => {
  it('writes pesos the Argentine way, currency after the number', () => {
    expect(formatArs(10_000)).toBe('10.000 ARS')
    expect(formatArs(1234.567)).toBe('1.234,57 ARS')
  })

  it('prices an order in sats, or in USDT when it is a USDT order', () => {
    expect(formatPayin({ amountSats: 12_345, amountUsdt: null })).toBe(
      '12,345 sats'
    )
    expect(formatPayin({ amountSats: 0, amountUsdt: 7.13 })).toBe('7.13 USDT')
  })

  it('quotes the rate per sat, or per USDT for a USDT order', () => {
    expect(
      formatSwapRate({
        amountArs: 10_000,
        amountSats: 12_500,
        amountUsdt: null
      })
    ).toBe('1 sat = 0,8000 ARS')
    expect(
      formatSwapRate({ amountArs: 10_000, amountSats: 0, amountUsdt: 8 })
    ).toBe('1 USDT = 1.250 ARS')
  })

  it('shows a dash instead of dividing by a missing price', () => {
    expect(formatRate(10_000, 0)).toBe('—')
    expect(formatSatRate(0)).toBe('—')
  })
})

describe('pay-in network', () => {
  it.each([
    ['lightning', 'Lightning'],
    ['bitcoin', 'On-chain'],
    ['polygon', 'USDT · Polygon']
  ] as const)('names %s as "%s"', (network, label) => {
    expect(railLabel(network)).toBe(label)
    render(<RailBadge network={network} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })
})

describe('PhaseBadge', () => {
  it.each([
    ['awaiting', 'Awaiting payment'],
    ['transferring', 'Transfer in progress'],
    ['completed', 'Delivered'],
    ['failed', 'Failed'],
    ['expired', 'Expired'],
    ['canceled', 'Canceled']
  ] as const)('reads a %s swap as "%s"', (phase, label) => {
    render(<PhaseBadge phase={phase} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })
})

describe('ownerDocument', () => {
  it('shows a person by the DNI inside their CUIT', () => {
    expect(ownerDocument(ACCOUNT.owners[0])).toBe('DNI 12.345.678')
  })

  it('shows a company, or an unparseable CUIT, by the CUIT itself', () => {
    expect(
      ownerDocument({ type: 'J', cuit: '30712345678', name: 'ACME SA' })
    ).toBe('CUIT 30712345678')
    expect(ownerDocument({ type: 'F', cuit: '20-1234', name: 'Ana' })).toBe(
      'CUIT 20-1234'
    )
  })

  it('shows nothing when the lookup returned no owner', () => {
    expect(ownerDocument(undefined)).toBeNull()
  })
})

describe('BankAccountCard', () => {
  it('shows the verified holder, their document, the bank, the CBU and the alias', () => {
    render(<BankAccountCard account={ACCOUNT} />)

    expect(screen.getByText('Juan Perez')).toBeInTheDocument()
    expect(screen.getByLabelText('Verified holder')).toBeInTheDocument()
    expect(
      screen.getByText('DNI 12.345.678 · Mercado Pago')
    ).toBeInTheDocument()
    expect(screen.getByText(CBU)).toBeInTheDocument()
    expect(screen.getByText('mi.alias.mp')).toBeInTheDocument()
  })

  it('keeps only the holder line when compact, and shows the bank logo when there is one', () => {
    render(
      <BankAccountCard
        compact
        account={{ ...ACCOUNT, icon: 'https://cdn.example/mp.png' }}
      />
    )

    expect(screen.getByRole('img', { name: 'Mercado Pago' })).toHaveAttribute(
      'src',
      'https://cdn.example/mp.png'
    )
    expect(screen.queryByText(CBU)).toBeNull()
  })

  it('does not invent a holder or an alias the lookup did not return', () => {
    render(
      <BankAccountCard account={{ ...ACCOUNT, alias: null, owners: [] }} />
    )

    expect(screen.getByText('Unknown holder')).toBeInTheDocument()
    expect(screen.getByText('Mercado Pago')).toBeInTheDocument()
    expect(screen.queryByText('Alias')).toBeNull()
  })
})
