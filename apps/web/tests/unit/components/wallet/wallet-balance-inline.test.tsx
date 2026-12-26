import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NwcBalanceState } from '@/lib/client/use-nwc-balance'

const mocks = vi.hoisted(() => ({
  balance: null as unknown,
  connectedTo: [] as (string | null)[]
}))

vi.mock('@/lib/client/use-nwc-balance', () => ({
  useNwcBalance: (nwc: string | null) => {
    mocks.connectedTo.push(nwc)
    return mocks.balance
  }
}))

import { WalletBalanceInline } from '@/components/wallet/wallet-balance-inline'

const NWC = 'nostr+walletconnect://inline-wallet'

function setBalance(over: Partial<NwcBalanceState>) {
  mocks.balance = {
    sats: null,
    loading: false,
    error: null,
    refetch: () => {},
    updatedAt: null,
    status: 'connecting',
    fromCache: false,
    ...over
  }
}

beforeEach(() => {
  mocks.connectedTo = []
  setBalance({})
})

describe('WalletBalanceInline', () => {
  it('shows the balance of the wallet it is given', () => {
    setBalance({ sats: 1_234_567, status: 'connected' })

    render(<WalletBalanceInline connectionString={NWC} />)

    expect(screen.getByText((1_234_567).toLocaleString())).toBeInTheDocument()
    expect(screen.getByText(/sats/)).toBeInTheDocument()
    expect(mocks.connectedTo).toEqual([NWC])
  })

  it('shows a zero balance as a number, not as loading', () => {
    setBalance({ sats: 0, status: 'connected' })

    render(<WalletBalanceInline connectionString={NWC} />)

    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.queryByLabelText('Loading balance')).toBeNull()
  })

  it('shows a labelled spinner until the wallet answers', () => {
    setBalance({ loading: true })

    render(<WalletBalanceInline connectionString={NWC} />)

    expect(screen.getByLabelText('Loading balance')).toBeInTheDocument()
    expect(screen.queryByText(/sats/)).toBeNull()
  })

  it('says the balance is unavailable when the wallet cannot be reached', () => {
    setBalance({ error: new Error('relay down'), status: 'disconnected' })

    render(<WalletBalanceInline connectionString={NWC} />)

    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(screen.queryByLabelText('Loading balance')).toBeNull()
  })

  it('keeps the last known balance when a refresh fails', () => {
    setBalance({ sats: 500, error: new Error('relay down') })

    render(<WalletBalanceInline connectionString={NWC} />)

    expect(screen.getByText('500')).toBeInTheDocument()
    expect(screen.queryByText('Unavailable')).toBeNull()
  })

  it('renders nothing for an address without a wallet of its own', () => {
    const { container } = render(
      <WalletBalanceInline connectionString={null} />
    )

    expect(container).toBeEmptyDOMElement()
    expect(mocks.connectedTo).toEqual([null])
  })
})
