import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ClaimPending,
  ClaimSuccess,
  ClaimTerminal
} from '@/components/withdraw-link/claim-result'

describe('ClaimSuccess', () => {
  it('names the amount and links to the wallet after a claim into an own wallet', () => {
    render(<ClaimSuccess amountSats={21000} showWallet />)

    expect(
      screen.getByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('21,000 sats are on their way to your wallet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open wallet' })).toHaveAttribute(
      'href',
      '/wallet'
    )
  })

  it('offers no wallet link after a claim to an outside destination', () => {
    render(<ClaimSuccess amountSats={500} showWallet={false} />)

    expect(
      screen.getByText('500 sats are on their way to your wallet.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('ClaimPending', () => {
  it('announces a payment not confirmed yet and tells the visitor there is nothing to do', () => {
    render(<ClaimPending />)

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Payment not confirmed yet')
    expect(status).toHaveTextContent(
      'It usually takes seconds, but it can take a day or more. You don’t need to do anything: this page updates by itself, and you can close it.'
    )
    // Unresolved is not failed: nothing invites a second attempt.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/try again|failed/i)).toBeNull()
  })
})

describe('ClaimTerminal', () => {
  it.each([
    [
      'claimed',
      'Already claimed',
      'These sats were already claimed. Each link works only once.'
    ],
    [
      'expired',
      'This link expired',
      'It wasn’t claimed in time. Ask the sender for a new one.'
    ],
    [
      'revoked',
      'Link cancelled',
      'The sender took these sats back before anyone claimed them.'
    ],
    [
      'notFound',
      'Link not found',
      'Check the link, or ask the sender for a new one.'
    ]
  ] as const)(
    'explains a %s link with no action to take',
    (kind, title, body) => {
      render(<ClaimTerminal kind={kind} />)

      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
      expect(screen.getByText(body)).toBeInTheDocument()
      expect(screen.queryByRole('button')).toBeNull()
    }
  )

  it('offers a retry for a link that could not be loaded', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<ClaimTerminal kind="failed" onRetry={onRetry} />)

    expect(
      screen.getByRole('heading', { name: 'We couldn’t load this link.' })
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
