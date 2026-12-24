import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'

import {
  AddressRedirectCard,
  AddressRoutingShortcuts
} from '@/components/admin/address-routing-shortcuts'

const WALLET_QUERY = 'configure=wallet&mode=custom_nwc&focus=wallet'
const REDIRECT_QUERY = 'configure=redirect&mode=alias&focus=redirect'

describe('AddressRoutingShortcuts', () => {
  it('opens the address on the wallet or the redirect configuration', () => {
    render(<AddressRoutingShortcuts username="alice" />)

    expect(
      screen.getByRole('link', { name: /Connect wallet/ })
    ).toHaveAttribute('href', `/admin/addresses/alice?${WALLET_QUERY}`)
    expect(screen.getByRole('link', { name: /Redirect/ })).toHaveAttribute(
      'href',
      `/admin/addresses/alice?${REDIRECT_QUERY}`
    )
    expect(
      screen.getByText('Receive straight into a wallet you control.')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Forward payments to another Lightning address.')
    ).toBeInTheDocument()
  })

  it('escapes a username that would otherwise change the path', () => {
    render(<AddressRoutingShortcuts username="a/b?c" />)

    expect(
      screen.getByRole('link', { name: /Connect wallet/ })
    ).toHaveAttribute('href', `/admin/addresses/a%2Fb%3Fc?${WALLET_QUERY}`)
  })

  it.each([null, undefined, ''])(
    'falls back to the address list when there is no address yet (%s)',
    username => {
      render(<AddressRoutingShortcuts username={username} />)

      expect(
        screen.getByRole('link', { name: /Connect wallet/ })
      ).toHaveAttribute('href', `/admin/addresses?${WALLET_QUERY}`)
      expect(screen.getByRole('link', { name: /Redirect/ })).toHaveAttribute(
        'href',
        `/admin/addresses?${REDIRECT_QUERY}`
      )
    }
  )
})

describe('AddressRedirectCard', () => {
  it('shows where the address forwards to and links to the redirect configuration', () => {
    render(<AddressRedirectCard username="alice" redirect="bob@getalby.com" />)

    const card = screen.getByRole('link', { name: /Redirecting to/ })
    expect(card).toHaveTextContent('bob@getalby.com')
    expect(card).toHaveAttribute(
      'href',
      `/admin/addresses/alice?${REDIRECT_QUERY}`
    )
  })
})
