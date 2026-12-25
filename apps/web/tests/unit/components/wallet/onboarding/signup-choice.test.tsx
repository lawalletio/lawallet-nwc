import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ push: vi.fn(), back: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, back: mocks.back })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { community_name: 'Sats Club' }, loading: false })
}))

vi.mock('@/lib/client/passkey-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-api')>()),
  isPasskeySupported: vi.fn(() => true)
}))

import { SignupChoice } from '@/components/wallet/onboarding/signup-choice'
import { isPasskeySupported } from '@/lib/client/passkey-api'

const link = (name: string) => screen.getByRole('link', { name })

beforeEach(() => {
  mocks.push.mockReset()
  mocks.back.mockReset()
  vi.mocked(isPasskeySupported).mockReturnValue(true)
})

describe('SignupChoice', () => {
  it('puts the passkey first where the browser supports one', () => {
    render(<SignupChoice />)

    expect(
      screen.getByText(/Use a passkey for the simplest start/)
    ).toBeInTheDocument()
    expect(screen.getAllByRole('link').map(l => l.textContent)).toEqual([
      'Create with a passkey',
      'Create a random key',
      'I already have a key'
    ])
    expect(link('Create with a passkey')).toHaveAttribute(
      'href',
      '/wallet/create-passkey'
    )
    expect(link('Create a random key')).toHaveAttribute(
      'href',
      '/wallet/create-account'
    )
    expect(link('I already have a key')).toHaveAttribute(
      'href',
      '/wallet/login'
    )
  })

  it('does not offer a passkey the browser cannot create', () => {
    vi.mocked(isPasskeySupported).mockReturnValue(false)
    render(<SignupChoice />)

    expect(
      screen.queryByRole('link', { name: 'Create with a passkey' })
    ).toBeNull()
    expect(
      screen.getByText(/LaWallet uses Nostr for identity/)
    ).toBeInTheDocument()
    expect(link('Create a random key')).toHaveAttribute(
      'href',
      '/wallet/create-account'
    )
    expect(link('I already have a key')).toHaveAttribute(
      'href',
      '/wallet/login'
    )
  })

  it('goes back to the landing, never out of the wallet', async () => {
    render(<SignupChoice />)

    await userEvent.click(screen.getByRole('button', { name: 'Go back' }))

    expect(mocks.push).toHaveBeenCalledWith('/wallet/landing')
    expect(mocks.back).not.toHaveBeenCalled()
  })
})
