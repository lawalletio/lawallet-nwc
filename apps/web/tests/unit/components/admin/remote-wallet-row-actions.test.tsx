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

import { RemoteWalletRowActions } from '@/components/admin/remote-wallet-row-actions'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'

function wallet(overrides: Partial<RemoteWalletData> = {}): RemoteWalletData {
  return {
    id: 'w1',
    name: 'Alby Hub',
    type: 'NWC',
    status: 'ACTIVE',
    isDefault: false,
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    diedAt: null,
    provider: null,
    lncurlServerUrl: null,
    ...overrides
  }
}

const WALLET = '/api/remote-wallets/w1'

/** Renders the row menu already open, the way a user reaches every action. */
async function openMenu(overrides: Partial<RemoteWalletData> = {}) {
  const user = userEvent.setup()
  const onChanged = vi.fn()
  render(
    <RemoteWalletRowActions wallet={wallet(overrides)} onChanged={onChanged} />
  )
  await user.click(screen.getByRole('button', { name: 'Actions for Alby Hub' }))
  await screen.findByRole('menu')
  return { user, onChanged }
}

const item = (name: string) => screen.getByRole('menuitem', { name })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('RemoteWalletRowActions', () => {
  describe('which actions a wallet offers', () => {
    it('offers every action on an active wallet that is not the primary one', async () => {
      await openMenu()

      expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual(
        ['Use for primary address', 'Rename…', 'Disable', 'Delete…']
      )
    })

    it('does not offer to make the primary wallet primary again', async () => {
      await openMenu({ isDefault: true })

      expect(
        screen.queryByRole('menuitem', { name: 'Use for primary address' })
      ).toBeNull()
    })

    it('offers to re-enable a disabled wallet but not to route the primary address through it', async () => {
      await openMenu({ status: 'DISABLED' })

      expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual(
        ['Rename…', 'Enable', 'Delete…']
      )
    })

    it('only lets a revoked wallet be deleted', async () => {
      await openMenu({ status: 'REVOKED' })

      expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual(
        ['Delete…']
      )
    })
  })

  describe('using the wallet for the primary address', () => {
    it('binds the primary address to the wallet and tells the list to refresh', async () => {
      const patched = respond('patch', WALLET, wallet({ isDefault: true }))
      const { user, onChanged } = await openMenu()

      await user.click(item('Use for primary address'))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ isDefault: true }])
      expect(toast.success).toHaveBeenCalledWith(
        'Primary address now uses “Alby Hub”'
      )
    })

    it('reports the failure and does not refresh the list', async () => {
      respondError('patch', WALLET, 400, 'This wallet cannot receive payments')
      const { user, onChanged } = await openMenu()

      await user.click(item('Use for primary address'))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'This wallet cannot receive payments'
        )
      )
      expect(onChanged).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('disables the row menu while the change is in flight', async () => {
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      server.use(
        http.patch(`*${WALLET}`, async () => {
          await gate
          return HttpResponse.json(wallet({ isDefault: true }))
        })
      )
      const { user, onChanged } = await openMenu()

      await user.click(item('Use for primary address'))

      const trigger = screen.getByRole('button', {
        name: 'Actions for Alby Hub'
      })
      await waitFor(() => expect(trigger).toBeDisabled())
      release()
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(trigger).toBeEnabled()
    })
  })

  describe('disabling and enabling', () => {
    it('disables an active wallet', async () => {
      const patched = respond('patch', WALLET, wallet({ status: 'DISABLED' }))
      const { user, onChanged } = await openMenu()

      await user.click(item('Disable'))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ status: 'DISABLED' }])
      expect(toast.success).toHaveBeenCalledWith('“Alby Hub” disabled')
    })

    it('re-enables a disabled wallet', async () => {
      const patched = respond('patch', WALLET, wallet())
      const { user, onChanged } = await openMenu({ status: 'DISABLED' })

      await user.click(item('Enable'))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ status: 'ACTIVE' }])
      expect(toast.success).toHaveBeenCalledWith('“Alby Hub” enabled')
    })

    it('says the wallet is gone when the server no longer has it', async () => {
      respondError('patch', WALLET, 404, 'Wallet not found')
      const { user, onChanged } = await openMenu()

      await user.click(item('Disable'))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Wallet not found')
      )
      expect(onChanged).not.toHaveBeenCalled()
    })
  })

  describe('renaming', () => {
    async function openRename() {
      const ctx = await openMenu()
      await ctx.user.click(item('Rename…'))
      const dialog = await screen.findByRole('dialog')
      return {
        ...ctx,
        dialog,
        name: within(dialog).getByLabelText('Name'),
        save: within(dialog).getByRole('button', { name: 'Save' })
      }
    }

    it('has nothing to save until the name actually changes', async () => {
      const patched = respond('patch', WALLET, wallet())
      const { user, name, save } = await openRename()

      expect(name).toHaveValue('Alby Hub')
      expect(save).toBeDisabled()
      await user.clear(name)
      expect(save).toBeDisabled()
      await user.type(name, '  Alby Hub  ')
      expect(save).toBeDisabled()
      await user.type(name, '{Enter}')
      await settle()

      expect(patched).toHaveLength(0)
    })

    it('saves the trimmed name and closes', async () => {
      const patched = respond('patch', WALLET, wallet({ name: 'Savings' }))
      const { user, onChanged, name, save } = await openRename()

      await user.clear(name)
      await user.type(name, '  Savings ')
      await user.click(save)

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ name: 'Savings' }])
      expect(toast.success).toHaveBeenCalledWith('Wallet renamed')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('keeps the dialog open with the server reason when the name is taken', async () => {
      respondError(
        'patch',
        WALLET,
        409,
        'A wallet with that name already exists'
      )
      const { user, onChanged, name, save } = await openRename()

      await user.clear(name)
      await user.type(name, 'Savings')
      await user.click(save)

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'A wallet with that name already exists'
        )
      )
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(name).toHaveValue('Savings')
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('discards the typed name when cancelled', async () => {
      const patched = respond('patch', WALLET, wallet())
      const { user, name, dialog } = await openRename()

      await user.clear(name)
      await user.type(name, 'Throwaway')
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

      await user.click(
        screen.getByRole('button', { name: 'Actions for Alby Hub' })
      )
      await user.click(await screen.findByRole('menuitem', { name: 'Rename…' }))

      expect(await screen.findByLabelText('Name')).toHaveValue('Alby Hub')
      expect(patched).toHaveLength(0)
    })
  })

  describe('deleting', () => {
    beforeEach(() => {
      respond('get', '/api/wallet/addresses', [
        {
          username: 'ana',
          isPrimary: true,
          mode: 'CUSTOM_NWC',
          nwcMode: 'SEND_RECEIVE',
          remoteWalletId: 'main',
          remoteWalletName: 'Main'
        }
      ])
      respond('get', '/api/wallet/cards', [{ id: 'c1', remoteWalletId: 'w1' }])
    })

    async function openDelete(overrides: Partial<RemoteWalletData> = {}) {
      const ctx = await openMenu(overrides)
      await ctx.user.click(item('Delete…'))
      const dialog = await screen.findByRole('alertdialog')
      // It checks what uses the wallet before it can be confirmed.
      await waitFor(() =>
        expect(
          within(dialog).getByRole('button', { name: 'Delete' })
        ).toBeEnabled()
      )
      return { ...ctx, dialog }
    }

    it('explains the consequences and deletes nothing when cancelled', async () => {
      const deleted = respond('delete', WALLET, { ok: true })
      const { user, onChanged, dialog } = await openDelete()

      expect(within(dialog).getByText('Delete “Alby Hub”?')).toBeInTheDocument()
      expect(
        within(dialog).getByText(/cannot be re-enabled/)
      ).toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await settle()

      expect(deleted).toHaveLength(0)
      expect(onChanged).not.toHaveBeenCalled()
    })

    it('says which wallet takes over what is bound to it', async () => {
      const { dialog } = await openDelete()

      expect(dialog).toHaveTextContent('1 card will pay from “Main”.')
    })

    it('deletes the wallet once confirmed', async () => {
      const deleted = respond('delete', WALLET, { ok: true })
      const { user, onChanged, dialog } = await openDelete()

      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(deleted.map(r => r.path)).toEqual([WALLET])
      expect(toast.success).toHaveBeenCalledWith('“Alby Hub” deleted')
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    })

    it('cannot be confirmed twice while the delete is in flight', async () => {
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      let requests = 0
      server.use(
        http.delete(`*${WALLET}`, async () => {
          requests += 1
          await gate
          return HttpResponse.json({ ok: true })
        })
      )
      const { user, onChanged, dialog } = await openDelete()
      const confirm = within(dialog).getByRole('button', { name: 'Delete' })

      await user.click(confirm)
      await waitFor(() => expect(confirm).toBeDisabled())
      expect(
        within(dialog).getByRole('button', { name: 'Cancel' })
      ).toBeDisabled()
      await user.click(confirm)
      release()

      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
      expect(requests).toBe(1)
    })

    it.each([
      [
        'the server gives a reason',
        () => respondError('delete', WALLET, 429, 'Too many requests'),
        'Too many requests'
      ],
      [
        'the wallet no longer exists',
        () => respondError('delete', WALLET, 404, 'Wallet not found'),
        'Wallet not found'
      ],
      [
        'the server fails without a reason',
        () => respondError('delete', WALLET, 500),
        'Request failed (500)'
      ]
    ])(
      'keeps the confirmation open and reports the error when %s',
      async (_case, arrange, message) => {
        arrange()
        const { user, onChanged, dialog } = await openDelete()

        await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message))
        expect(screen.getByRole('alertdialog')).toBeInTheDocument()
        expect(onChanged).not.toHaveBeenCalled()
        expect(toast.success).not.toHaveBeenCalled()
      }
    )

    it('reports a dropped connection instead of claiming the wallet was deleted', async () => {
      respondNetworkFailure('delete', WALLET)
      const { user, onChanged, dialog } = await openDelete()

      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
      expect(toast.success).not.toHaveBeenCalled()
      expect(onChanged).not.toHaveBeenCalled()
    })
  })
})
