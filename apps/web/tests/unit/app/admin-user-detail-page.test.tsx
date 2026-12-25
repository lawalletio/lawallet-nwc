import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { SESSION_PUBKEY } from '@/tests/helpers/admin-session'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('@/components/admin/stat-card', async () =>
  (await import('@/tests/helpers/admin-page')).statCardMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const nostr = vi.hoisted(() => ({
  profile: null as Record<string, string> | null,
  verified: null as string | null
}))
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({
    profile: nostr.profile,
    loading: false,
    updateProfile: vi.fn()
  })
}))
vi.mock('@/lib/client/nip05-claim-status', () => ({
  useVerifiedNip05: () => nostr.verified
}))

vi.mock('@/components/admin/edit-profile-dialog', () => ({
  EditProfileDialog: ({
    open,
    pubkey,
    onOpenChange
  }: {
    open: boolean
    pubkey: string
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" aria-label={`Edit profile of ${pubkey}`}>
        <button onClick={() => onOpenChange(false)}>Close editor</button>
      </div>
    ) : null
}))
vi.mock('@/components/admin/relay-editor-dialog', () => ({
  RelayEditorDialog: ({
    open,
    relays,
    onSaved
  }: {
    open: boolean
    relays: string[]
    onSaved: () => void
  }) =>
    open ? (
      <div role="dialog" aria-label="Edit relays">
        {relays.join(' ')}
        <button onClick={onSaved}>Save relays</button>
      </div>
    ) : null
}))
vi.mock('@/components/admin/impersonate-user-button', () => ({
  ImpersonateUserButton: ({ pubkey }: { pubkey: string }) => (
    <button>Impersonate {pubkey}</button>
  )
}))

import UserDetailPage from '@/app/admin/users/[userId]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { toNpub, truncateNpub } from '@/lib/client/format'
import { Role } from '@/lib/auth/permissions'

const ID = 'user-1'
const USER = `/api/users/${ID}`
const ROLE = `${USER}/role`
const OTHER = 'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'

function address(overrides: Record<string, unknown> = {}) {
  return {
    username: 'alice',
    mode: 'CUSTOM_NWC',
    redirect: null,
    remoteWalletId: 'w-1',
    remoteWalletName: 'Main',
    isPrimary: true,
    nwcMode: 'NONE',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function userDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    pubkey: OTHER,
    role: 'USER',
    createdAt: '2026-01-01T00:00:00.000Z',
    relays: ['wss://relay.one', 'wss://relay.two'],
    addresses: [address()],
    transactions: { total: 9, paid: 7, paidSats: 21000 },
    ...overrides
  }
}

async function showUser(overrides: Record<string, unknown> = {}) {
  const gets = respond('get', USER, userDetail(overrides))
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <UserDetailPage {...createParamsPromise({ userId: ID })} />
      </Suspense>
    )
  })
  await screen.findByText(/^Joined /)
  return gets
}

const stat = (name: string) => within(screen.getByRole('group', { name }))
const addressRow = (username: string) =>
  within(screen.getByText(username).closest('tr') as HTMLElement)

beforeEach(() => {
  clearApiCache()
  resetPage()
  toast.success.mockReset()
  toast.error.mockReset()
  nostr.profile = null
  nostr.verified = null
  respond('get', '/api/settings', { domain: 'lawallet.io' })
})

describe('/admin/users/[userId]', () => {
  describe('loading', () => {
    it('says the user was not found for an id that does not exist', async () => {
      respondError('get', USER, 404, 'User not found')
      await act(async () => {
        render(
          <Suspense fallback={null}>
            <UserDetailPage {...createParamsPromise({ userId: ID })} />
          </Suspense>
        )
      })

      expect(await screen.findByText(/not found/i)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it('does not call a user that could not be read "not found", and shows them once the retry succeeds', async () => {
      respondError('get', USER, 500, 'database unavailable')
      await act(async () => {
        render(
          <Suspense fallback={null}>
            <UserDetailPage {...createParamsPromise({ userId: ID })} />
          </Suspense>
        )
      })

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.queryByText(/not found/i)).toBeNull()

      respond('get', USER, userDetail())
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByText(/^Joined /)).toBeInTheDocument()
    })
  })

  describe('an admin looking at another user', () => {
    it('shows who they are, their activity and what each address does', async () => {
      nostr.profile = {
        displayName: 'Alice A.',
        nip05: 'alice@nostr.example',
        about: 'Runs the meetup',
        banner: 'https://img.example/banner.png',
        picture: 'https://img.example/alice.png'
      }
      await showUser({
        addresses: [
          address(),
          address({
            username: 'shop',
            mode: 'ALIAS',
            redirect: 'pay@other.example',
            isPrimary: false
          }),
          address({
            username: 'tips',
            mode: 'PROXY_ALIAS',
            redirect: 'cold@other.example',
            isPrimary: false
          }),
          address({ username: 'spare', mode: 'IDLE', isPrimary: false })
        ]
      })

      expect(
        screen.getByRole('heading', { name: 'Alice A.' })
      ).toBeInTheDocument()
      expect(screen.getByText('alice@nostr.example')).toBeInTheDocument()
      expect(screen.getByText('Runs the meetup')).toBeInTheDocument()
      expect(screen.getByText('2 relays')).toBeInTheDocument()
      expect(stat('Lightning addresses').getByText('4')).toBeInTheDocument()
      expect(stat('Transactions').getByText('9')).toBeInTheDocument()
      expect(stat('Transactions').getByText('7 paid')).toBeInTheDocument()
      expect(stat('Paid volume').getByText('21,000 sats')).toBeInTheDocument()

      expect(addressRow('alice').getByText('Custom NWC')).toBeInTheDocument()
      expect(addressRow('alice').getByText('Primary')).toBeInTheDocument()
      expect(
        addressRow('shop').getByText('pay@other.example')
      ).toBeInTheDocument()
      expect(
        addressRow('tips').getByText('Proxy → cold@other.example')
      ).toBeInTheDocument()
      expect(addressRow('spare').getByText('Idle')).toBeInTheDocument()
      expect(addressRow('shop').queryByText('Primary')).toBeNull()
      expect(
        addressRow('shop').getByRole('link', { name: /shop/ })
      ).toHaveAttribute('href', '/admin/addresses/shop')
    })

    it('falls back to the npub when the user has no Nostr profile', async () => {
      await showUser({ relays: ['wss://relay.one'], addresses: [] })

      expect(
        screen.getByRole('heading', { name: truncateNpub(OTHER) })
      ).toBeInTheDocument()
      expect(screen.getByText('1 relay')).toBeInTheDocument()
      expect(
        screen.getByText('This user has no Lightning addresses.')
      ).toBeInTheDocument()
    })

    it('offers impersonation and address editing, but not the owner-only actions', async () => {
      const user = userEvent.setup()
      await showUser()

      expect(
        screen.getByRole('button', { name: `Impersonate ${OTHER}` })
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Edit profile' })).toBeNull()
      expect(
        screen.queryByRole('button', { name: 'Edit Nostr relays' })
      ).toBeNull()
      expect(
        screen.queryByRole('button', { name: 'Change cover image' })
      ).toBeNull()

      await user.click(
        screen.getByRole('button', { name: 'Actions for alice@lawallet.io' })
      )
      const menu = within(await screen.findByRole('menu'))
      expect(
        menu.queryByRole('menuitem', { name: 'Set as primary' })
      ).toBeNull()

      await user.click(menu.getByRole('menuitem', { name: 'Edit' }))
      expect(nav.router.push).toHaveBeenCalledWith('/admin/addresses/alice')
    })

    it('copies the full lightning address, domain included', async () => {
      const user = userEvent.setup()
      await showUser()

      await user.click(
        screen.getByRole('button', { name: 'Copy alice@lawallet.io' })
      )

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Copied alice@lawallet.io')
      )
      expect(await navigator.clipboard.readText()).toBe('alice@lawallet.io')
    })

    it('copies the npub, not the hex key', async () => {
      const user = userEvent.setup()
      await showUser()

      await user.click(screen.getByRole('button', { name: 'Copy npub' }))

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('npub copied')
      )
      expect(await navigator.clipboard.readText()).toBe(toNpub(OTHER))
    })

    it('says so when the browser refuses the copy', async () => {
      const user = userEvent.setup()
      await showUser()
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
        new Error('denied')
      )

      await user.click(screen.getByRole('button', { name: 'Copy npub' }))
      await user.click(
        screen.getByRole('button', { name: 'Copy alice@lawallet.io' })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Could not copy to clipboard')
      )
      expect(toast.error).toHaveBeenCalledWith('Could not copy')
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  describe('changing a role', () => {
    async function pickRole(
      user: ReturnType<typeof userEvent.setup>,
      name: string
    ) {
      await user.click(screen.getByRole('combobox', { name: 'Change role' }))
      await user.click(await screen.findByRole('option', { name }))
    }

    it('sends the new role once, as soon as it is picked, and reloads the user', async () => {
      await showUser()
      const puts = respond('put', ROLE, { userId: ID, role: 'OPERATOR' })
      const reloads = respond('get', USER, userDetail({ role: 'OPERATOR' }))
      const user = userEvent.setup()

      await pickRole(user, 'Operator')

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Role updated to Operator')
      )
      expect(puts.map(r => r.body)).toEqual([{ role: 'OPERATOR' }])
      await waitFor(() => expect(reloads).toHaveLength(1))
      expect(
        screen.getByRole('combobox', { name: 'Change role' })
      ).toHaveTextContent('Operator')
    })

    it("shows the server's message when the change is refused and puts the picker back on the real role", async () => {
      await showUser()
      const puts = respondError(
        'put',
        ROLE,
        403,
        'Cannot demote the last administrator'
      )
      const reloads = respond('get', USER, userDetail())
      const user = userEvent.setup()

      await pickRole(user, 'Viewer')

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Cannot demote the last administrator'
        )
      )
      expect(puts).toHaveLength(1)
      expect(toast.success).not.toHaveBeenCalled()
      await waitFor(() => expect(reloads).toHaveLength(1))
      expect(
        screen.getByRole('combobox', { name: 'Change role' })
      ).toHaveTextContent('User')
    })

    it('sends nothing when the current role is picked again', async () => {
      await showUser()
      const puts = respond('put', ROLE, { userId: ID, role: 'USER' })
      const user = userEvent.setup()

      await pickRole(user, 'User')

      await settle()
      expect(puts).toHaveLength(0)
    })

    it('does not let a caller grant a role above their own', async () => {
      // A device token can carry users:manage_roles on an OPERATOR session.
      signInAs(Role.OPERATOR, { isAuthorized: () => true })
      await showUser()
      const user = userEvent.setup()

      await user.click(screen.getByRole('combobox', { name: 'Change role' }))

      expect(
        await screen.findByRole('option', { name: 'Admin' })
      ).toHaveAttribute('aria-disabled', 'true')
      expect(
        screen.getByRole('option', { name: 'Operator' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('shows the role as read-only to a caller who cannot manage roles', async () => {
      signInAs(Role.OPERATOR)
      await showUser({ role: 'ADMIN' })

      expect(screen.queryByRole('combobox', { name: 'Change role' })).toBeNull()
      expect(screen.getByText('Admin')).toBeInTheDocument()
    })
  })

  describe('a non-admin looking at another user', () => {
    it('gets a read-only address table: no links, no actions, no impersonation', async () => {
      signInAs(Role.OPERATOR)
      await showUser()

      expect(screen.getByText('alice')).toBeInTheDocument()
      expect(addressRow('alice').queryByRole('link')).toBeNull()
      expect(
        screen.queryByRole('button', { name: 'Actions for alice@lawallet.io' })
      ).toBeNull()
      expect(screen.queryByRole('button', { name: /Impersonate/ })).toBeNull()
    })
  })

  describe('looking at your own profile', () => {
    const OWN = { pubkey: SESSION_PUBKEY, role: 'ADMIN' }
    const TWO = [
      address(),
      address({ username: 'shop', mode: 'IDLE', isPrimary: false })
    ]
    const PRIMARY = '/api/wallet/addresses/shop/primary'

    it('cannot change your own role', async () => {
      await showUser(OWN)

      expect(
        screen.getByRole('combobox', { name: 'Change role' })
      ).toBeDisabled()
      expect(screen.queryByRole('button', { name: /Impersonate/ })).toBeNull()
    })

    it('opens the profile editor from the button, the avatar and the cover', async () => {
      nostr.verified = 'alice@lawallet.io'
      const user = userEvent.setup()
      await showUser(OWN)

      expect(
        screen.getByLabelText('Verified as alice@lawallet.io')
      ).toBeInTheDocument()
      for (const name of [
        'Edit profile',
        'Change avatar',
        'Change cover image'
      ]) {
        await user.click(screen.getByRole('button', { name }))
        const editor = screen.getByRole('dialog', {
          name: `Edit profile of ${SESSION_PUBKEY}`
        })
        await user.click(
          within(editor).getByRole('button', { name: 'Close editor' })
        )
        expect(screen.queryByRole('dialog')).toBeNull()
      }
    })

    it('opens the relay editor on your relays and reloads after a save', async () => {
      const gets = await showUser(OWN)
      const user = userEvent.setup()

      await user.click(
        screen.getByRole('button', { name: 'Edit Nostr relays' })
      )
      const editor = within(screen.getByRole('dialog', { name: 'Edit relays' }))
      expect(
        editor.getByText(/wss:\/\/relay\.one wss:\/\/relay\.two/)
      ).toBeInTheDocument()

      await user.click(editor.getByRole('button', { name: 'Save relays' }))
      await waitFor(() => expect(gets).toHaveLength(2))
    })

    async function setShopAsPrimary(user: ReturnType<typeof userEvent.setup>) {
      await user.click(
        screen.getByRole('button', { name: 'Actions for shop@lawallet.io' })
      )
      await user.click(
        await screen.findByRole('menuitem', { name: 'Set as primary' })
      )
    }

    it('makes another address primary with one request', async () => {
      await showUser({ ...OWN, addresses: TWO })
      const posts = respond('post', PRIMARY, { ok: true })
      respond(
        'get',
        USER,
        userDetail({
          ...OWN,
          addresses: [
            address({ isPrimary: false }),
            address({ username: 'shop', mode: 'IDLE' })
          ]
        })
      )
      const user = userEvent.setup()

      await setShopAsPrimary(user)

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'shop@lawallet.io is now primary'
        )
      )
      expect(posts).toHaveLength(1)
      expect(addressRow('shop').getByText('Primary')).toBeInTheDocument()
      expect(addressRow('alice').queryByText('Primary')).toBeNull()
    })

    it("shows the server's message when that is refused and leaves the primary where it was", async () => {
      await showUser({ ...OWN, addresses: TWO })
      respondError('post', PRIMARY, 409, 'Address is not verified')
      const user = userEvent.setup()

      await setShopAsPrimary(user)

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Address is not verified')
      )
      await waitFor(() =>
        expect(addressRow('alice').getByText('Primary')).toBeInTheDocument()
      )
      expect(addressRow('shop').queryByText('Primary')).toBeNull()
    })

    it('does not offer to make the primary address primary again', async () => {
      await showUser({ ...OWN, addresses: TWO })
      const user = userEvent.setup()

      await user.click(
        screen.getByRole('button', { name: 'Actions for alice@lawallet.io' })
      )

      expect(
        await screen.findByRole('menuitem', { name: 'Set as primary' })
      ).toHaveAttribute('aria-disabled', 'true')
    })
  })
})
