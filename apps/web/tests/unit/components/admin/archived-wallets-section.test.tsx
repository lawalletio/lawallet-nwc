import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { ArchivedWalletsSection } from '@/components/admin/archived-wallets-section'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'

function wallet(overrides: Partial<RemoteWalletData> = {}): RemoteWalletData {
  return {
    id: 'w1',
    name: 'Old LNCurl',
    type: 'NWC',
    status: 'DEAD',
    isDefault: false,
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-03T13:05:00.000Z',
    diedAt: '2026-10-03T13:05:00.000Z',
    diedReason: 'idle',
    provider: 'lncurl',
    lncurlServerUrl: null,
    ...overrides
  }
}

const BALANCE = '/api/remote-wallets/w1/balance'
const WALLET = '/api/remote-wallets/w1'

function renderSection(wallets: RemoteWalletData[] = [wallet()]) {
  const onChanged = vi.fn()
  render(<ArchivedWalletsSection wallets={wallets} onChanged={onChanged} />)
  return { onChanged }
}

async function openRestore(user = userEvent.setup()) {
  await user.click(screen.getByRole('button', { name: 'Restore Old LNCurl' }))
  return { user, dialog: await screen.findByRole('alertdialog') }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('ArchivedWalletsSection', () => {
  it('shows nothing when no wallet is archived', () => {
    renderSection([])

    expect(screen.queryByText('Archived wallets')).toBeNull()
  })

  it('lists each archived wallet with why it died and how long it lived', () => {
    renderSection([
      wallet(),
      wallet({
        id: 'w2',
        name: 'Never paired',
        diedReason: 'warmup_failed',
        createdAt: '2026-10-01T10:00:00.000Z',
        diedAt: '2026-10-01T10:00:20.000Z'
      }),
      wallet({ id: 'w3', name: 'Legacy row', diedAt: null, diedReason: null })
    ])

    const row = (name: string) =>
      within(screen.getByText(name).closest('tr') as HTMLElement)

    expect(row('Old LNCurl').getByText('Idle over 48h')).toBeInTheDocument()
    expect(row('Old LNCurl').getByText('2d 3h 5m')).toBeInTheDocument()
    expect(row('Never paired').getByText('Never connected')).toBeInTheDocument()
    expect(row('Never paired').getByText('0m')).toBeInTheDocument()
    // No death date on older rows: nothing is invented for it.
    expect(row('Legacy row').getAllByText('—')).toHaveLength(3)
  })

  it.each([
    ['unresponsive', 'Stopped answering'],
    ['replaced', 'Replaced after a failed invoice']
  ])('spells out the "%s" archive reason', (diedReason, label) => {
    renderSection([wallet({ diedReason })])

    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('pages through more than ten archived wallets', async () => {
    const user = userEvent.setup()
    renderSection(
      Array.from({ length: 11 }, (_, i) =>
        wallet({ id: `w${i}`, name: `Wallet ${i}` })
      )
    )

    expect(screen.getByText('Wallet 9')).toBeInTheDocument()
    expect(screen.queryByText('Wallet 10')).toBeNull()

    await user.click(
      screen.getByRole('button', { name: 'Next archived wallets page' })
    )

    expect(screen.getByText('Wallet 10')).toBeInTheDocument()
    expect(screen.queryByText('Wallet 9')).toBeNull()
  })

  describe('restoring', () => {
    it('shows the balance the wallet still holds before it is restored', async () => {
      let answer!: () => void
      const asked = new Promise<void>(resolve => (answer = resolve))
      server.use(
        http.get(`*${BALANCE}`, async () => {
          await asked
          return HttpResponse.json({ balanceSats: 21000, reachable: true })
        })
      )
      renderSection()

      const { dialog } = await openRestore()

      expect(
        within(dialog).getByText('Checking current balance…')
      ).toBeInTheDocument()
      expect(
        within(dialog).getByRole('button', { name: 'Restore' })
      ).toBeDisabled()
      answer()
      expect(
        await within(dialog).findByText(`${(21000).toLocaleString()} sats`)
      ).toBeInTheDocument()
      expect(
        within(dialog).getByRole('button', { name: 'Restore' })
      ).toBeEnabled()
    })

    it.each([
      [
        'answers as unreachable',
        () => respond('get', BALANCE, { balanceSats: 0, reachable: false })
      ],
      ['cannot be asked', () => respondNetworkFailure('get', BALANCE)],
      ['is refused by the server', () => respondError('get', BALANCE, 503)]
    ])(
      'warns that the wallet may be gone when its balance %s',
      async (_case, arrange) => {
        arrange()
        renderSection()

        const { dialog } = await openRestore()

        expect(
          await within(dialog).findByText(/The wallet didn’t answer/)
        ).toBeInTheDocument()
        expect(within(dialog).queryByText(/Current balance/)).toBeNull()
        // The owner may still know better: restoring stays possible.
        expect(
          within(dialog).getByRole('button', { name: 'Restore' })
        ).toBeEnabled()
      }
    )

    it('sends nothing until the restore is confirmed', async () => {
      respond('get', BALANCE, { balanceSats: 5 })
      const patched = respond('patch', WALLET, wallet({ status: 'ACTIVE' }))
      const { onChanged } = renderSection()

      const { user, dialog } = await openRestore()
      await within(dialog).findByText(/Current balance/)
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await settle()

      expect(patched).toHaveLength(0)
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('reactivates the wallet as the primary address wallet by default', async () => {
      respond('get', BALANCE, { balanceSats: 5 })
      const patched = respond('patch', WALLET, wallet({ status: 'ACTIVE' }))
      const { onChanged } = renderSection()

      const { user, dialog } = await openRestore()
      await within(dialog).findByText(/Current balance/)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([
        { status: 'ACTIVE', isDefault: true }
      ])
      expect(toast.success).toHaveBeenCalledWith('“Old LNCurl” restored')
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    })

    it('leaves the primary address alone when the owner opts out', async () => {
      respond('get', BALANCE, { balanceSats: 5 })
      const patched = respond('patch', WALLET, wallet({ status: 'ACTIVE' }))
      renderSection()

      const { user, dialog } = await openRestore()
      await within(dialog).findByText(/Current balance/)
      await user.click(
        within(dialog).getByRole('checkbox', {
          name: 'Use it for my primary Lightning Address'
        })
      )
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))

      await waitFor(() => expect(patched).toHaveLength(1))
      expect(patched[0].body).toEqual({ status: 'ACTIVE' })
    })

    it('cannot be submitted twice while the restore is in flight', async () => {
      respond('get', BALANCE, { balanceSats: 5 })
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      let requests = 0
      server.use(
        http.patch(`*${WALLET}`, async () => {
          requests += 1
          await gate
          return HttpResponse.json(wallet({ status: 'ACTIVE' }))
        })
      )
      const { onChanged } = renderSection()

      const { user, dialog } = await openRestore()
      await within(dialog).findByText(/Current balance/)
      const restore = within(dialog).getByRole('button', { name: 'Restore' })
      await user.click(restore)

      await waitFor(() => expect(restore).toBeDisabled())
      expect(
        within(dialog).getByRole('button', { name: 'Cancel' })
      ).toBeDisabled()
      await user.click(restore)
      release()

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(requests).toBe(1)
    })

    it('keeps the dialog open and reports why the server refused', async () => {
      respond('get', BALANCE, { balanceSats: 5 })
      respondError('patch', WALLET, 409, 'Wallet name is already in use')
      const { onChanged } = renderSection()

      const { user, dialog } = await openRestore()
      await within(dialog).findByText(/Current balance/)
      await user.click(within(dialog).getByRole('button', { name: 'Restore' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Wallet name is already in use'
        )
      )
      expect(screen.getByRole('alertdialog')).toBeInTheDocument()
      expect(onChanged).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  describe('removing permanently', () => {
    const remove = () =>
      screen.getByRole('button', { name: 'Remove Old LNCurl permanently' })

    it('asks for confirmation and deletes nothing when cancelled', async () => {
      const deleted = respond('delete', WALLET, null, 204)
      const user = userEvent.setup()
      const { onChanged } = renderSection()

      await user.click(remove())
      const dialog = await screen.findByRole('alertdialog')
      expect(
        within(dialog).getByText('Remove “Old LNCurl” permanently?')
      ).toBeInTheDocument()
      expect(within(dialog).getByText(/can’t be undone/)).toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await settle()

      expect(deleted).toHaveLength(0)
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('hard-deletes the wallet once confirmed', async () => {
      const deleted = respond('delete', WALLET, { ok: true })
      const user = userEvent.setup()
      const { onChanged } = renderSection()

      await user.click(remove())
      const dialog = await screen.findByRole('alertdialog')
      await user.click(
        within(dialog).getByRole('button', { name: 'Remove permanently' })
      )

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(deleted.map(r => r.path)).toEqual([`${WALLET}?permanent=true`])
      expect(toast.success).toHaveBeenCalledWith('“Old LNCurl” removed')
    })

    it('reports a refusal and leaves the wallet listed', async () => {
      const reason =
        'This wallet has an unresolved card payment and cannot be removed yet'
      respondError('delete', WALLET, 409, reason)
      const user = userEvent.setup()
      const { onChanged } = renderSection()

      await user.click(remove())
      const dialog = await screen.findByRole('alertdialog')
      await user.click(
        within(dialog).getByRole('button', { name: 'Remove permanently' })
      )

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(reason))
      expect(onChanged).not.toHaveBeenCalled()
      expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    })
  })
})
