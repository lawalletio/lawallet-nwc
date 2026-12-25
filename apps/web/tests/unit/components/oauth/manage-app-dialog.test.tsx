import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { ManageAppDialog } from '@/components/oauth/manage-app-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { OAuthGrantSummary } from '@/lib/client/oauth-api'

const GRANT_PATH = '/api/oauth/grants/grant-1'

function grant(overrides: Partial<OAuthGrantSummary> = {}): OAuthGrantSummary {
  return {
    id: 'grant-1',
    clientName: 'Claude',
    scopes: ['read', 'write'],
    spendLimitSats: null,
    wallets: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    lastUsedAt: null,
    ...overrides
  }
}

const SPENDER = grant({
  scopes: ['read', 'spend'],
  spendLimitSats: 5000,
  wallets: [{ id: 'w1', name: 'Spending' }]
})

function wallet(id: string, name: string, isDefault = false) {
  return {
    id,
    name,
    type: 'NWC',
    status: 'ACTIVE',
    isDefault,
    provider: null,
    lncurlServerUrl: null,
    diedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

const onOpenChange = vi.fn<(open: boolean) => void>()

function open(summary: OAuthGrantSummary | null = grant()) {
  render(<ManageAppDialog grant={summary} onOpenChange={onOpenChange} />)
}

const read = () => screen.getByRole('checkbox', { name: /View balances/ })
const write = () => screen.getByRole('checkbox', { name: /Create and change/ })
const spend = () => screen.getByRole('checkbox', { name: /Send payments/ })
const save = () => screen.getByRole('button', { name: 'Save changes' })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  onOpenChange.mockReset()
  respond('get', '/api/remote-wallets', [
    wallet('w1', 'Spending', true),
    wallet('w2', 'Savings')
  ])
  respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 1200 })
  respond('get', '/api/remote-wallets/w2/balance', { balanceSats: 90000 })
})

describe('ManageAppDialog', () => {
  it('shows nothing while no app is being managed', () => {
    open(null)

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows what the app may do today: read implied and locked by write, no spending', () => {
    open()

    expect(
      screen.getByRole('dialog', { name: 'Manage Claude' })
    ).toBeInTheDocument()
    expect(read()).toBeChecked()
    expect(read()).toBeDisabled()
    expect(write()).toBeChecked()
    expect(spend()).not.toBeChecked()
    // Spending is off, so neither its limit nor its wallets are offered.
    expect(screen.queryByText('Daily limit')).toBeNull()
    expect(screen.queryByText('Wallets it can use')).toBeNull()
  })

  it('shows the saved spend limit and wallets of an app that may spend', async () => {
    open(SPENDER)

    expect(spend()).toBeChecked()
    expect(write()).not.toBeChecked()
    expect(screen.getByText('5,000 sats')).toBeInTheDocument()
    expect(
      await screen.findByRole('radio', { name: 'Only selected wallets' })
    ).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Spending' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Savings' })).not.toBeChecked()
  })

  it('saves reduced permissions with one PATCH, without a spend limit, and closes', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: grant() })
    const user = userEvent.setup()
    open()
    await user.click(write())
    // With write gone, read is the app's own choice again.
    expect(read()).toBeEnabled()
    await user.click(save())

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Access updated for Claude')
    )
    expect(patches).toHaveLength(1)
    expect(patches[0].body).toEqual({ scopes: ['read'], walletIds: null })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('takes spending away from an app: no limit and no wallets are sent', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: grant() })
    const user = userEvent.setup()
    open(SPENDER)
    await user.click(spend())
    await user.click(save())

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0].body).toEqual({ scopes: ['read'], walletIds: null })
  })

  it('grants spending with the default daily limit and every wallet unless narrowed', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: grant() })
    const user = userEvent.setup()
    open()
    await user.click(spend())

    expect(screen.getByText('10,000 sats')).toBeInTheDocument()
    expect(
      await screen.findByText(
        'The app can use all 2 of your wallets, and any you add later.'
      )
    ).toBeInTheDocument()

    await user.click(save())
    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0].body).toEqual({
      scopes: ['read', 'write', 'spend'],
      spendLimitSats: 10000,
      walletIds: null
    })
  })

  it('saves the edited limit and the wallets picked', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: SPENDER })
    const user = userEvent.setup()
    open(SPENDER)
    await user.click(screen.getByRole('button', { name: 'Edit daily limit' }))
    const limit = screen.getByLabelText('Daily limit (sats)')
    await user.clear(limit)
    await user.type(limit, '250')
    await user.click(await screen.findByRole('checkbox', { name: 'Savings' }))
    await user.click(save())

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0].body).toEqual({
      scopes: ['read', 'spend'],
      spendLimitSats: 250,
      walletIds: ['w1', 'w2']
    })
  })

  it('refuses a spend limit outside 1 to 10,000,000 sats', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: SPENDER })
    const user = userEvent.setup()
    open(SPENDER)
    await screen.findByRole('checkbox', { name: 'Spending' })
    await user.click(screen.getByRole('button', { name: 'Edit daily limit' }))
    const limit = screen.getByLabelText('Daily limit (sats)')

    for (const value of ['0', '10000001']) {
      await user.clear(limit)
      await user.type(limit, value)
      expect(
        screen.getByText('Enter a whole number of sats from 1 to 10,000,000.')
      ).toBeInTheDocument()
      expect(save()).toBeDisabled()
    }

    await user.clear(limit)
    await user.type(limit, '10000000')
    expect(save()).toBeEnabled()
    expect(patches).toHaveLength(0)
  })

  it('refuses a spending app with no wallet selected', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: SPENDER })
    const user = userEvent.setup()
    open(SPENDER)
    await user.click(await screen.findByRole('checkbox', { name: 'Spending' }))

    expect(screen.getByText('Select at least one wallet.')).toBeInTheDocument()
    expect(save()).toBeDisabled()
    await user.click(save())
    await settle()
    expect(patches).toHaveLength(0)
  })

  it('refuses to save an app with no permission at all', async () => {
    const user = userEvent.setup()
    open()
    await user.click(write())
    await user.click(read())

    expect(read()).not.toBeChecked()
    expect(save()).toBeDisabled()
  })

  it('does not let spending be saved while the wallets failed to load', async () => {
    respondError('get', '/api/remote-wallets', 500, 'Wallet service down')
    const user = userEvent.setup()
    open()
    await user.click(spend())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load your wallets: Wallet service down"
    )
    expect(save()).toBeDisabled()

    // Without spend the wallets are irrelevant, and saving is possible again.
    await user.click(spend())
    expect(save()).toBeEnabled()
  })

  it('stays open with the server’s reason when the change is refused', async () => {
    const patches = respondError('patch', GRANT_PATH, 404, 'Grant was revoked')
    const user = userEvent.setup()
    open()
    await user.click(write())
    await user.click(save())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Grant was revoked')
    )
    expect(patches).toHaveLength(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(save()).toBeEnabled()
  })

  it('closes without saving on Cancel', async () => {
    const patches = respond('patch', GRANT_PATH, { grant: grant() })
    const user = userEvent.setup()
    open()
    await user.click(write())
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    await settle()
    expect(patches).toHaveLength(0)
  })
})
