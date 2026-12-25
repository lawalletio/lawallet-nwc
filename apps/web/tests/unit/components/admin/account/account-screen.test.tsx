import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  auth,
  JWT,
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  requestSigner: vi.fn(),
  search: '',
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn()
}))

vi.mock('@/components/admin/auth-context', async () => {
  const harness = await import('@/tests/helpers/client-hooks')
  return {
    useAuth: () => ({
      ...harness.auth,
      signer: null,
      requestSigner: mocks.requestSigner
    })
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search)
}))

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo
  }
}))

// happy-dom has no WebAuthn API — keep the browser layer out entirely.
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: vi.fn(() => true),
  startRegistration: vi.fn(),
  startAuthentication: vi.fn()
}))

// Relay lookups for avatars are not this screen's business.
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({
    profile: null,
    loading: false,
    updateProfile: vi.fn()
  })
}))

// The merge wizard has its own tests; here only the ticket it is opened with.
vi.mock('@/lib/client/account-api', () => ({
  proveNostrKey: vi.fn(),
  provePasskeyAccount: vi.fn(),
  fetchMergePreview: vi.fn(),
  commitMerge: vi.fn()
}))

import { AccountScreen } from '@/components/admin/account/account-screen'
import { SidebarProvider } from '@/components/ui/sidebar'
import { fetchMergePreview } from '@/lib/client/account-api'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { toNpub, truncateNpub } from '@/lib/client/format'

const ACCOUNT = '/api/account'
const PK_MAIN = 'a'.repeat(64)
const PK_WORK = 'b'.repeat(64)
const identityPath = (pubkey: string) => `${ACCOUNT}/identities/${pubkey}`

const SUMMARY = {
  userId: 'user-1',
  primaryPubkey: PK_MAIN,
  identities: [
    {
      pubkey: PK_MAIN,
      isPrimary: true,
      label: 'Main key',
      createdAt: '2026-01-10T00:00:00.000Z',
      custodied: true
    },
    {
      pubkey: PK_WORK,
      isPrimary: false,
      label: null,
      createdAt: '2026-06-10T00:00:00.000Z'
    }
  ],
  credentials: [],
  emails: [],
  hasManagedKey: false,
  managedKeyExported: false
}

function serve(summary: object = SUMMARY) {
  respond('get', '/api/settings', { email_login_enabled: 'true' })
  respond('get', '/api/auth/passkey/credentials', {
    credentials: [],
    hasManagedKey: false,
    managedKeyExported: false
  })
  respond('get', '/api/oauth/grants', { grants: [] })
  server.use(
    http.get('*/.well-known/oauth-protected-resource', () =>
      HttpResponse.json({ resource: 'https://app.example.com/api/mcp' })
    )
  )
  return respond('get', ACCOUNT, summary)
}

function mount() {
  const user = userEvent.setup()
  render(
    <SidebarProvider>
      <AccountScreen />
    </SidebarProvider>
  )
  return user
}

type User = ReturnType<typeof userEvent.setup>

/** Opens the actions menu of the nth identity (0 = primary). */
async function openActions(user: User, index: number) {
  const triggers = await screen.findAllByRole('button', {
    name: 'Identity actions'
  })
  await user.click(triggers[index])
  return screen.findByRole('menu')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.search = ''
  clearApiCache()
  resetHarness()
  auth.role = 'ADMIN'
  window.history.replaceState(null, '', '/admin/account')
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('AccountScreen — identities', () => {
  it('lists every linked key and marks the primary and the server-custodied one', async () => {
    const reads = serve()
    mount()

    expect(await screen.findByText(truncateNpub(PK_MAIN))).toBeInTheDocument()
    expect(screen.getByText(truncateNpub(PK_WORK))).toBeInTheDocument()
    expect(screen.getAllByText('Primary')).toHaveLength(1)
    expect(screen.getAllByText('Custodied')).toHaveLength(1)
    expect(screen.getByText(/^Main key · Linked/)).toBeInTheDocument()
    expect(reads[0].authorization).toBe(`Bearer ${JWT}`)
  })

  it('puts the custody badge on the key the server holds, not on the others', async () => {
    serve()
    mount()

    const row = (pubkey: string) =>
      screen.getByRole('button', { name: truncateNpub(pubkey) }).parentElement!
    await screen.findByText(truncateNpub(PK_MAIN))

    expect(within(row(PK_MAIN)).getByText('Custodied')).toBeInTheDocument()
    expect(within(row(PK_WORK)).queryByText('Custodied')).toBeNull()
  })

  it('copies the whole npub of an identity, and says so when the browser refuses', async () => {
    serve()
    const user = mount()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    const npub = await screen.findByRole('button', {
      name: truncateNpub(PK_WORK)
    })

    await user.click(npub)
    expect(writeText).toHaveBeenCalledWith(toNpub(PK_WORK))
    expect(mocks.toastSuccess).toHaveBeenCalledWith('npub copied to clipboard')

    writeText.mockRejectedValue(new Error('denied'))
    await user.click(npub)
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not copy')
    )
  })

  it("shows the server's error instead of an empty account, and loads it on retry", async () => {
    let fail = true
    respond('get', '/api/settings', {})
    server.use(
      http.get(`*${ACCOUNT}`, () =>
        fail
          ? HttpResponse.json(
              { error: { message: 'Session expired', code: 'UNAUTHORIZED' } },
              { status: 401 }
            )
          : HttpResponse.json(SUMMARY)
      )
    )
    const user = mount()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your account")
    expect(alert).toHaveTextContent('Session expired')
    expect(
      screen.queryByRole('button', { name: 'Link / merge account' })
    ).toBeNull()

    fail = false
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText(truncateNpub(PK_MAIN))).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps an email being typed when a later read of the account fails', async () => {
    serve()
    const user = mount()
    const email = await screen.findByPlaceholderText('you@example.com')
    await user.type(email, 'new@exa')

    const failed = respondError('get', ACCOUNT, 500, 'Database unavailable')
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(failed.length).toBeGreaterThan(0))
    await settle()

    expect(email).toBeInTheDocument()
    expect(email).toHaveValue('new@exa')
    expect(screen.getByText(truncateNpub(PK_MAIN))).toBeInTheDocument()
  })

  it('does not offer to make the primary key primary again', async () => {
    serve()
    const user = mount()

    const menu = await openActions(user, 0)

    expect(
      within(menu).queryByRole('menuitem', { name: 'Make primary' })
    ).toBeNull()
    expect(
      within(menu).getByRole('menuitem', { name: 'Rename' })
    ).toBeInTheDocument()
  })

  it('promotes exactly the chosen key and confirms once the session presents it', async () => {
    serve()
    const patches = respond('patch', identityPath(PK_WORK), {})
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Make primary'
      })
    )

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Primary identity updated'
      )
    )
    expect(patches.map(patch => patch.body)).toEqual([{ isPrimary: true }])
    expect(mocks.requestSigner).not.toHaveBeenCalled()
  })

  it('unlocks a signer to re-mint the session when the switch succeeded but the session still shows the old key', async () => {
    serve()
    respond('patch', identityPath(PK_WORK), {})
    const signer = { fake: 'signer' }
    auth.refreshSession.mockResolvedValueOnce(false).mockResolvedValue(true)
    mocks.requestSigner.mockResolvedValue(signer)
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Make primary'
      })
    )

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Primary identity updated'
      )
    )
    expect(auth.refreshSession).toHaveBeenLastCalledWith(signer)
  })

  it('says the new primary shows after the next sign-in when the admin declines to unlock a signer', async () => {
    serve()
    respond('patch', identityPath(PK_WORK), {})
    auth.refreshSession.mockResolvedValue(false)
    mocks.requestSigner.mockRejectedValue(new Error('Dismissed'))
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Make primary'
      })
    )

    await waitFor(() =>
      expect(mocks.toastInfo).toHaveBeenCalledWith(
        'Primary updated — the new identity shows after your next sign-in'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("shows the server's error when the primary cannot be changed, and reports no update", async () => {
    serve()
    respondError(
      'patch',
      identityPath(PK_WORK),
      409,
      'Export the custodied key before changing the primary'
    )
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Make primary'
      })
    )

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Export the custodied key before changing the primary'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(auth.refreshSession).not.toHaveBeenCalled()
  })

  it('renames a key to the label typed, trimmed, starting from its current label', async () => {
    serve()
    const patches = respond('patch', identityPath(PK_MAIN), {})
    const user = mount()

    await user.click(
      within(await openActions(user, 0)).getByRole('menuitem', {
        name: 'Rename'
      })
    )
    const dialog = await screen.findByRole('dialog', {
      name: 'Rename identity'
    })
    expect(dialog).toHaveTextContent(truncateNpub(PK_MAIN))
    const label = within(dialog).getByLabelText('Label')
    expect(label).toHaveValue('Main key')
    await user.clear(label)
    await user.type(label, '  Cold storage ')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Identity renamed')
    )
    expect(patches.map(patch => patch.body)).toEqual([
      { label: 'Cold storage' }
    ])
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Rename identity' })
      ).toBeNull()
    )
  })

  it('removes the label when it is saved empty', async () => {
    serve()
    const patches = respond('patch', identityPath(PK_MAIN), {})
    const user = mount()

    await user.click(
      within(await openActions(user, 0)).getByRole('menuitem', {
        name: 'Rename'
      })
    )
    const dialog = await screen.findByRole('dialog', {
      name: 'Rename identity'
    })
    await user.clear(within(dialog).getByLabelText('Label'))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0].body).toEqual({ label: null })
  })

  it("keeps the rename dialog open with what was typed and shows the server's error when the rename fails", async () => {
    serve()
    respondError('patch', identityPath(PK_WORK), 400, 'Label is too long')
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Rename'
      })
    )
    const dialog = await screen.findByRole('dialog', {
      name: 'Rename identity'
    })
    await user.type(within(dialog).getByLabelText('Label'), 'Work key')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Label is too long')
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(within(dialog).getByLabelText('Label')).toHaveValue('Work key')
  })

  it('unlinks nothing until the admin confirms a dialog naming the key', async () => {
    serve()
    const deletes = respond('delete', identityPath(PK_WORK), {})
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Unlink'
      })
    )
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Unlink this identity?'
    })
    expect(dialog).toHaveTextContent(truncateNpub(PK_WORK))
    expect(dialog).toHaveTextContent(
      'you will no longer be able to sign in to this account with this key'
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(deletes).toHaveLength(0)
  })

  it('unlinks exactly the confirmed key', async () => {
    serve()
    const deletes = respond('delete', identityPath(PK_WORK), {
      message: 'Identity unlinked',
      pubkey: PK_WORK
    })
    const untouched = respond('delete', identityPath(PK_MAIN), {})
    const user = mount()

    await user.click(
      within(await openActions(user, 1)).getByRole('menuitem', {
        name: 'Unlink'
      })
    )
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Unlink'
      })
    )

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Identity unlinked')
    )
    expect(deletes).toHaveLength(1)
    expect(untouched).toHaveLength(0)
  })

  it("shows the server's reason when a key cannot be unlinked, and reports nothing as unlinked", async () => {
    serve()
    respondError(
      'delete',
      identityPath(PK_MAIN),
      409,
      'The primary identity cannot be unlinked'
    )
    const user = mount()

    await user.click(
      within(await openActions(user, 0)).getByRole('menuitem', {
        name: 'Unlink'
      })
    )
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Unlink'
      })
    )

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'The primary identity cannot be unlinked'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(truncateNpub(PK_MAIN))).toBeInTheDocument()
  })
})

describe('AccountScreen — tabs and linking', () => {
  it('offers device tokens to operators and up, and not to viewers', async () => {
    serve()
    auth.role = 'VIEWER'
    const { unmount } = render(
      <SidebarProvider>
        <AccountScreen />
      </SidebarProvider>
    )
    await screen.findByText(truncateNpub(PK_MAIN))
    expect(
      screen.getByRole('button', { name: 'Login methods' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Device tokens' })).toBeNull()
    unmount()

    auth.role = 'OPERATOR'
    clearApiCache()
    mount()

    expect(
      await screen.findByRole('button', { name: 'Device tokens' })
    ).toBeInTheDocument()
  })

  it('falls back to the login methods when a viewer asks for the device tokens tab by URL', async () => {
    serve()
    auth.role = 'VIEWER'
    mocks.search = 'tab=device-tokens'
    mount()

    expect(await screen.findByText(truncateNpub(PK_MAIN))).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Link / merge account' })
    ).toBeInTheDocument()
  })

  it('navigates to the chosen tab', async () => {
    serve()
    const user = mount()
    await screen.findByText(truncateNpub(PK_MAIN))

    await user.click(screen.getByRole('button', { name: 'Connected apps' }))

    expect(mocks.push).toHaveBeenCalledWith('/admin/account?tab=apps')
    // Until the address changes, the tab on screen is still the current one.
    expect(
      screen.getByRole('button', { name: 'Connected apps' })
    ).not.toHaveAttribute('aria-current')
  })

  it('shows the connected apps instead of the login methods on the apps tab', async () => {
    serve()
    mocks.search = 'tab=apps'
    mount()

    expect(
      await screen.findByText(
        'AI assistants and other apps you allowed to use this account.'
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Link / merge account' })
    ).toBeNull()
  })

  it('opens the link-or-merge wizard on request', async () => {
    serve()
    const user = mount()

    await user.click(
      await screen.findByRole('button', { name: 'Link / merge account' })
    )

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(fetchMergePreview).not.toHaveBeenCalled()
  })

  it('opens the merge wizard on the ticket from an email link, explains why, and removes the ticket from the URL', async () => {
    serve()
    vi.mocked(fetchMergePreview).mockRejectedValue(
      new Error('Merge ticket expired')
    )
    window.history.replaceState(
      null,
      '',
      '/admin/account?tab=login#merge=ticket-123'
    )
    mount()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(
      'That email signs in to another account. Review and merge it into this one.'
    )
    await waitFor(() =>
      expect(fetchMergePreview).toHaveBeenCalledWith(JWT, 'ticket-123')
    )
    // The ticket is a bearer secret: it must not linger in the address bar.
    expect(window.location.hash).toBe('')
    expect(window.location.search).toBe('?tab=login')
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Merge ticket expired')
    )
  })
})
