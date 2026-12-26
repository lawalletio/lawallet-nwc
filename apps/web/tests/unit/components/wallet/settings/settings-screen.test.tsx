import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import packageJson from '@/package.json'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  logout: vi.fn(),
  settings: undefined as { community_name?: string } | undefined
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, back: vi.fn(), push: vi.fn() }),
  usePathname: () => '/wallet/settings'
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ logout: mocks.logout })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: mocks.settings, loading: false })
}))

import { SettingsScreen } from '@/components/wallet/settings/settings-screen'

const CONFIRM =
  'Remove this wallet from the device? You can sign back in with your private key.'

beforeEach(() => {
  mocks.replace.mockReset()
  mocks.logout.mockReset()
  mocks.settings = { community_name: 'Sats Club' }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** happy-dom has no `confirm`; the answer is the user's. */
function answerConfirm(answer: boolean) {
  const confirm = vi.fn((_message?: string) => answer)
  vi.stubGlobal('confirm', confirm)
  return confirm
}

describe('SettingsScreen', () => {
  it.each([
    ['Profile', '/wallet/settings/profile'],
    ['My cards', '/wallet/settings/cards'],
    ['Security', '/wallet/settings/security'],
    ['Remote wallets', '/wallet/settings/remote-wallets'],
    ['Language', '/wallet/settings/language'],
    ['Currencies', '/wallet/settings/currencies'],
    ['Payment sound', '/wallet/settings/payment-sound']
  ])('links %s to its own screen', (name, href) => {
    render(<SettingsScreen />)
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', href)
  })

  it.each([
    ['Help center', 'https://docs.lawallet.io'],
    ['Report a bug', 'https://github.com/lawalletio/lawallet-nwc/issues']
  ])('opens %s in a new tab without handing over the opener', (name, href) => {
    render(<SettingsScreen />)
    const link = screen.getByRole('link', { name })
    expect(link).toHaveAttribute('href', href)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('goes back to the wallet home, not to wherever the browser came from', async () => {
    render(<SettingsScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })

  it('keeps the wallet when the removal prompt is declined', async () => {
    const confirm = answerConfirm(false)
    render(<SettingsScreen />)

    await userEvent.click(screen.getByRole('button', { name: 'Remove wallet' }))

    expect(confirm).toHaveBeenCalledWith(CONFIRM)
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('signs out and returns to the landing once removal is confirmed', async () => {
    answerConfirm(true)
    render(<SettingsScreen />)

    await userEvent.click(screen.getByRole('button', { name: 'Remove wallet' }))

    expect(mocks.logout).toHaveBeenCalledTimes(1)
    expect(mocks.replace).toHaveBeenCalledWith('/wallet/landing')
  })

  it('signs the footer with the community name and the running version', () => {
    render(<SettingsScreen />)
    expect(screen.getByText('Sats Club')).toBeInTheDocument()
    expect(screen.getByText('Community by LaWallet')).toBeInTheDocument()
    expect(
      screen.getByText(`Version ${packageJson.version}`)
    ).toBeInTheDocument()
  })

  it.each([undefined, { community_name: '   ' }])(
    'falls back to LaWallet when the community has no name (%o)',
    settings => {
      mocks.settings = settings
      render(<SettingsScreen />)
      expect(screen.getByText('LaWallet')).toBeInTheDocument()
    }
  )
})
