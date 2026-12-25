import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RelayErrorBadge } from '@/components/wallet/shared/relay-error-badge'

type Props = Parameters<typeof RelayErrorBadge>[0]

function show(overrides: Partial<Props> = {}) {
  const onRetry = vi.fn()
  render(
    <RelayErrorBadge
      status="disconnected"
      error={null}
      hasCachedValue={false}
      onRetry={onRetry}
      {...overrides}
    />
  )
  return onRetry
}

describe('RelayErrorBadge', () => {
  it('shows nothing while the wallet relay is connected', () => {
    show({ status: 'connected' })

    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says Offline outright when there is no balance to show', () => {
    show()

    expect(screen.getByRole('button', { name: 'Offline' })).toBeInTheDocument()
  })

  it('shrinks to a labelled mark when a cached balance is still on screen', () => {
    show({ hasCachedValue: true })

    expect(
      screen.getByRole('button', { name: 'Relay error — tap for details' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Offline')).toBeNull()
  })

  it('flags an error even when the relay still reports as connected', () => {
    show({ status: 'connected', error: new Error('boom') })

    expect(screen.getByRole('button', { name: 'Offline' })).toBeInTheDocument()
  })

  it.each([
    [
      null,
      'Last request to the wallet relay failed. The wallet will keep retrying in the background.'
    ],
    [
      new Error('NIP-47 reply timeout after 30s'),
      'The wallet relay timed out. Check the device hosting your wallet, or your internet connection.'
    ],
    [
      new Error('Failed to connect to wss://relay.example'),
      'Could not reach the wallet relay. Check your internet connection and try again.'
    ],
    [new Error('Wallet is locked'), 'Wallet is locked']
  ])('explains the failure on tap (%s)', async (error, message) => {
    const user = userEvent.setup()
    show({ error })

    await user.click(screen.getByRole('button', { name: 'Offline' }))

    expect(
      await screen.findByText('Wallet relay unavailable')
    ).toBeInTheDocument()
    expect(screen.getByText(message)).toBeInTheDocument()
  })

  it('retries the connection from the explanation', async () => {
    const user = userEvent.setup()
    const onRetry = show({ hasCachedValue: true })

    await user.click(
      screen.getByRole('button', { name: 'Relay error — tap for details' })
    )
    expect(onRetry).not.toHaveBeenCalled()
    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
