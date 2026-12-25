import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  auth,
  resetHarness,
  respond,
  settle
} from '@/tests/helpers/client-hooks'

const replace = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('next/image', () => ({ __esModule: true, default: () => null }))

import { ClaimDialog } from '@/components/landing/claim-dialog'
import { ClaimAddressScreen } from '@/components/wallet/claim/claim-address-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'

function settings(registration_user_enabled?: string) {
  return respond('get', '/api/settings', {
    domain: 'lawallet.io',
    ...(registration_user_enabled ? { registration_user_enabled } : {})
  })
}

const domainShown = () => screen.findByText('@lawallet.io')

beforeEach(() => {
  clearApiCache()
  resetHarness()
  replace.mockReset()
})

describe('claiming an address while only admins may create one', () => {
  it('says so in the wallet instead of showing the form', async () => {
    settings('false')
    render(<ClaimAddressScreen />)

    expect(
      await screen.findByRole('heading', { name: 'New addresses are closed' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('leaves a way out after activating a card, where the header has none', async () => {
    settings('false')
    render(<ClaimAddressScreen fromActivate />)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Go to wallet' })
    )
    expect(replace).toHaveBeenCalledWith('/wallet')
  })

  it('keeps the form for an admin', async () => {
    auth.role = 'ADMIN'
    settings('false')
    render(<ClaimAddressScreen />)

    await domainShown()
    expect(screen.getByRole('textbox')).toBeInTheDocument()
  })

  it.each([undefined, 'true'])(
    'keeps the form while registration is open (%s)',
    async value => {
      settings(value)
      render(<ClaimAddressScreen />)

      await domainShown()
      expect(screen.getByRole('textbox')).toBeInTheDocument()
    }
  )

  it('tells a visitor of the landing page before they pick a name', async () => {
    auth.role = null
    settings('false')
    render(<ClaimDialog open onOpenChange={vi.fn()} domain="lawallet.io" />)

    expect(
      await screen.findByRole('dialog', { name: 'New addresses are closed' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('still lets a signed-in admin claim from the landing page', async () => {
    auth.role = 'ADMIN'
    const reads = settings('false')
    render(<ClaimDialog open onOpenChange={vi.fn()} domain="lawallet.io" />)

    await waitFor(() => expect(reads).toHaveLength(1))
    await settle()
    expect(
      screen.getByRole('textbox', { name: 'Username' })
    ).toBeInTheDocument()
  })
})
