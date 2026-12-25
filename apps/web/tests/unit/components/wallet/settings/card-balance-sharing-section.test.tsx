import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { CardBalanceSharingSection } from '@/components/wallet/settings/card-balance-sharing-section'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ME = '/api/users/me'
const SHARING = '/api/users/me/card-balance-sharing'

const toggle = () =>
  screen.getByRole('switch', { name: 'Show balance at checkout' })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

describe('CardBalanceSharingSection', () => {
  it('cannot be changed before the current setting is known', async () => {
    respond('get', ME, { cardBalanceShared: false })
    render(<CardBalanceSharingSection />)

    expect(toggle()).toBeDisabled()
    expect(
      screen.getByText(/the point of sale can show your wallet balance/)
    ).toBeInTheDocument()

    await waitFor(() => expect(toggle()).toBeEnabled())
    expect(toggle()).toHaveAttribute('aria-checked', 'false')
  })

  it('stays locked when the account does not report the setting', async () => {
    const reads = respond('get', ME, { pubkey: 'user-pubkey' })
    render(<CardBalanceSharingSection />)

    await waitFor(() => expect(reads).toHaveLength(1))
    await settle()
    expect(toggle()).toBeDisabled()
  })

  it('hides the balance, confirms it and reloads the account', async () => {
    let shared = true
    const reads = respond('get', ME, () => ({ cardBalanceShared: shared }))
    const writes = respond('put', SHARING, () => {
      shared = false
      return { cardBalanceShared: false }
    })
    render(<CardBalanceSharingSection />)
    await waitFor(() =>
      expect(toggle()).toHaveAttribute('aria-checked', 'true')
    )

    await userEvent.click(toggle())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Balance hidden at checkout'
      )
    )
    expect(writes).toEqual([
      {
        method: 'PUT',
        path: SHARING,
        body: { enabled: false },
        authorization: `Bearer ${JWT}`
      }
    ])
    await waitFor(() => expect(reads).toHaveLength(2))
    expect(toggle()).toHaveAttribute('aria-checked', 'false')
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('shows the balance again', async () => {
    respond('get', ME, { cardBalanceShared: false })
    const writes = respond('put', SHARING, { cardBalanceShared: true })
    render(<CardBalanceSharingSection />)
    await waitFor(() => expect(toggle()).toBeEnabled())

    await userEvent.click(toggle())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Balance shown at checkout'
      )
    )
    expect(writes.map(r => r.body)).toEqual([{ enabled: true }])
    expect(toggle()).toHaveAttribute('aria-checked', 'true')
  })

  it('flips at once and cannot be flipped again while it saves', async () => {
    respond('get', ME, { cardBalanceShared: true })
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let writes = 0
    server.use(
      http.put(`*${SHARING}`, async () => {
        writes += 1
        await gate
        return HttpResponse.json({ cardBalanceShared: false })
      })
    )
    const user = userEvent.setup()
    render(<CardBalanceSharingSection />)
    await waitFor(() => expect(toggle()).toBeEnabled())

    await user.click(toggle())

    await waitFor(() => expect(toggle()).toBeDisabled())
    expect(toggle()).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle())

    release()
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
    expect(writes).toBe(1)
  })

  it('puts the switch back and shows the server message when saving is refused', async () => {
    respond('get', ME, { cardBalanceShared: true })
    respondError('put', SHARING, 403, 'Not allowed for this account')
    render(<CardBalanceSharingSection />)
    await waitFor(() => expect(toggle()).toBeEnabled())

    await userEvent.click(toggle())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Not allowed for this account'
      )
    )
    expect(toggle()).toHaveAttribute('aria-checked', 'true')
    expect(toggle()).toBeEnabled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('puts the switch back when the network drops', async () => {
    respond('get', ME, { cardBalanceShared: true })
    respondNetworkFailure('put', SHARING)
    render(<CardBalanceSharingSection />)
    await waitFor(() => expect(toggle()).toBeEnabled())

    await userEvent.click(toggle())

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    expect(toggle()).toHaveAttribute('aria-checked', 'true')
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })
})
