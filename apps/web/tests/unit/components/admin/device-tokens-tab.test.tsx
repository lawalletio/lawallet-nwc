import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  // One stable object: the hooks key their callbacks on apiClient identity.
  auth: {
    status: 'authenticated',
    pubkey: 'a'.repeat(64),
    role: 'ADMIN',
    apiClient: { get: vi.fn(), post: vi.fn() }
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => mocks.auth
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

vi.mock('@/components/admin/user-selector', () => ({
  UserSelector: () => null
}))

import { DeviceTokensTab } from '@/components/admin/account/device-tokens-tab'

const { get, post } = mocks.auth.apiClient
const JTI = '3f2b1c9e-8a47-4d5e-9b61-0c2d4e6f8a10'

const tokenIdField = () => screen.getByLabelText('Token ID')
const revokeButton = () => screen.getByRole('button', { name: 'Revoke' })

async function askToRevoke(typed: string) {
  await userEvent.type(tokenIdField(), typed)
  await userEvent.click(revokeButton())
  return screen.findByRole('alertdialog')
}

beforeEach(() => {
  mocks.auth.role = 'ADMIN'
  get.mockReset().mockResolvedValue({ userId: 'user-1' })
  post.mockReset().mockResolvedValue({ revoked: true, jti: JTI })
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

describe('DeviceTokensTab', () => {
  it('states the 30-day maximum and that a token can be revoked', () => {
    render(<DeviceTokensTab />)

    expect(screen.getByText(/from 1 minute to 30 days/i)).toBeTruthy()
    expect(screen.getByText(/can be revoked by its token id/i)).toBeTruthy()
    expect(screen.queryByText(/can.t be revoked/i)).toBeNull()
    expect(screen.queryByText(/no maximum/i)).toBeNull()
  })

  it('says where to find a token id', () => {
    render(<DeviceTokensTab />)

    expect(
      screen.getByText(/shown when the token is generated.*activity log/i)
    ).toBeTruthy()
  })

  it('only offers Revoke once the field holds a token id', async () => {
    render(<DeviceTokensTab />)
    expect(revokeButton()).toHaveProperty('disabled', true)

    await userEvent.type(tokenIdField(), 'not-a-token-id')
    expect(revokeButton()).toHaveProperty('disabled', true)

    await userEvent.clear(tokenIdField())
    await userEvent.type(tokenIdField(), JTI)
    expect(revokeButton()).toHaveProperty('disabled', false)
  })

  it('revokes the pasted id after a confirmation', async () => {
    render(<DeviceTokensTab />)

    const dialog = await askToRevoke(`  ${JTI} `)
    expect(post).not.toHaveBeenCalled()
    expect(within(dialog).getByText(JTI)).toBeTruthy()

    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Revoke' })
    )

    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/auth/qr-jwt/revoke', { jti: JTI })
    )
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Device token revoked')
    )
    expect(tokenIdField()).toHaveProperty('value', '')
  })

  it('revokes nothing when the confirmation is cancelled', async () => {
    render(<DeviceTokensTab />)

    const dialog = await askToRevoke(JTI)
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    )

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(post).not.toHaveBeenCalled()
    expect(tokenIdField()).toHaveProperty('value', JTI)
  })

  it('keeps the id and reports the error when the revocation fails', async () => {
    post.mockRejectedValue(new Error('Service temporarily unavailable'))
    render(<DeviceTokensTab />)

    const dialog = await askToRevoke(JTI)
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Revoke' })
    )

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Service temporarily unavailable'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(tokenIdField()).toHaveProperty('value', JTI)
  })

  it('offers no revoke field to an operator, who cannot call the route', () => {
    mocks.auth.role = 'OPERATOR'
    render(<DeviceTokensTab />)

    expect(screen.queryByLabelText('Token ID')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull()
    expect(screen.getByRole('button', { name: /generate token/i })).toBeTruthy()
  })
})
