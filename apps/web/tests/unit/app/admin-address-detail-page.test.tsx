import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  configure,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  respond,
  respondError,
  settle,
  type SeenRequest
} from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'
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

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

// Children with their own tests: they show what the page handed them.
vi.mock('@/components/wallet/shared/lightning-address-input', () => ({
  LightningAddressInput: ({
    id,
    value,
    onChange,
    disabled,
    invalid,
    inputRef
  }: {
    id: string
    value: string
    onChange: (value: string) => void
    disabled?: boolean
    invalid?: boolean
    inputRef?: React.Ref<HTMLInputElement>
  }) => (
    <input
      id={id}
      ref={inputRef}
      value={value}
      disabled={disabled}
      aria-invalid={invalid || undefined}
      onChange={event => onChange(event.target.value)}
    />
  )
}))
vi.mock('@/components/admin/create-remote-wallet-dialog', () => ({
  CreateRemoteWalletDialog: ({
    open,
    onCreated
  }: {
    open: boolean
    onCreated: (wallet: { id: string }) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="Connect a wallet">
        <button onClick={() => onCreated({ id: 'w-new' })}>
          Finish connecting
        </button>
      </div>
    ) : null
}))
vi.mock('@/components/wallet/address-invoices-card', () => ({
  AddressInvoicesCard: ({ username }: { username: string }) => (
    <p>Invoices of {username}</p>
  )
}))
vi.mock('@/components/wallet/proxy-pending-balance-card', () => ({
  ProxyPendingBalanceCard: ({
    configuredDestination
  }: {
    configuredDestination: string | null
  }) => <p>Pending proxy balance for {configuredDestination}</p>
}))
vi.mock('@/components/wallet/proxy-forwarding-activity', () => ({
  ProxyForwardingActivity: () => <p>Forwarding activity</p>
}))

import AdminAddressEditPage from '@/app/admin/addresses/[username]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { truncateNpub } from '@/lib/client/format'

// These flows chain several requests; on a loaded machine one of them has
// outlasted the default 1s wait without anything being wrong.
configure({ asyncUtilTimeout: 4000 })
vi.setConfig({ testTimeout: 20_000 })

const PATH = '/api/wallet/addresses/alice'
const PROBE = '/api/wallet/addresses/alias-probe'
const OWNER = 'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'

type Wallet = {
  id: string
  name: string
  type: 'NWC'
  status: 'ACTIVE' | 'DISABLED'
  isDefault: boolean
}

const TREASURY: Wallet = {
  id: 'w-treasury',
  name: 'Treasury',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false
}
const MAIN: Wallet = {
  ...TREASURY,
  id: 'w-main',
  name: 'Main',
  isDefault: true
}
const RETIRED: Wallet = {
  ...TREASURY,
  id: 'w-retired',
  name: 'Retired',
  status: 'DISABLED',
  isDefault: true
}

let revision = 0

function detail(
  address: Record<string, unknown> = {},
  rest: Record<string, unknown> = {}
) {
  return {
    address: {
      username: 'alice',
      mode: 'IDLE',
      redirect: null,
      remoteWalletId: null,
      remoteWalletName: null,
      isPrimary: false,
      nwcMode: 'NONE',
      silentPaymentAddress: null,
      bolt12Offer: null,
      usdtPolygonAddress: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...address
    },
    wallets: [] as Wallet[],
    effectiveConnectionString: null,
    deferredProxyEnabled: false,
    silentPaymentsEnabled: false,
    bolt12OffersEnabled: false,
    isOwner: true,
    ownerPubkey: OWNER,
    ...rest
  }
}

/** The stored address: a successful write changes what the next read returns. */
let stored: ReturnType<typeof detail>

function serve(
  address: Record<string, unknown> = {},
  rest: Record<string, unknown> = {}
) {
  stored = detail(address, rest)
  return respond('get', PATH, () => stored)
}

/** Stores a change to the address row, with a new `updatedAt` like the server. */
function store(change: Record<string, unknown>) {
  revision += 1
  stored = {
    ...stored,
    address: {
      ...stored.address,
      ...change,
      updatedAt: new Date(Date.UTC(2026, 1, 1, 0, 0, revision)).toISOString()
    }
  }
  return stored.address
}

/** PUT that stores what it was sent. */
function acceptWrites(): SeenRequest[] {
  return respond('put', PATH, seen =>
    store(seen[seen.length - 1].body as Record<string, unknown>)
  )
}

async function renderPage() {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <AdminAddressEditPage {...createParamsPromise({ username: 'alice' })} />
      </Suspense>
    )
  })
}

async function showAddress(
  address: Record<string, unknown> = {},
  rest: Record<string, unknown> = {}
) {
  serve(address, rest)
  await renderPage()
  await screen.findByRole('tablist', { name: 'Address sections' })
  // The domain comes from the settings, a second request.
  await screen.findByText('example.com')
}

function probeResult(checks: Partial<Record<string, boolean>> = {}) {
  const check = (key: string) => ({
    ok: checks[key] ?? true,
    message: `${key} ${(checks[key] ?? true) ? 'looks good' : 'is missing'}`
  })
  return {
    address: 'bob@example.com',
    canSave: checks.lud16 ?? true,
    checks: {
      lud16: check('lud16'),
      lud21: check('lud21'),
      nip57: check('nip57'),
      lud12: check('lud12')
    }
  }
}

const saveButton = () => screen.getByRole('button', { name: 'Save' })

async function openModeForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Switch' }))
}

async function chooseAlias(
  user: ReturnType<typeof userEvent.setup>,
  redirect: string
) {
  await openModeForm(user)
  await user.click(screen.getByRole('radio', { name: /Alias/ }))
  await user.type(screen.getByLabelText('Redirect to'), redirect)
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.pathname = '/admin/addresses/alice'
  toast.success.mockReset()
  toast.error.mockReset()
  respond('get', '/api/settings', { domain: 'example.com' })
})

describe('/admin/addresses/[username]', () => {
  describe('loading the address', () => {
    it('says the address does not exist on a 404 and offers the way back to the list', async () => {
      respondError('get', PATH, 404, 'Lightning address not found')
      const user = userEvent.setup()
      await renderPage()

      expect(await screen.findByText('Address not found.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
      expect(screen.queryByRole('tab', { name: 'Danger' })).toBeNull()

      await user.click(
        screen.getByRole('button', { name: 'Back to addresses' })
      )
      expect(nav.router.push).toHaveBeenCalledWith('/admin/addresses')
    })

    it('does not call a server failure "not found", and shows the address once the retry succeeds', async () => {
      respondError('get', PATH, 500, 'relation does not exist')
      const user = userEvent.setup()
      await renderPage()

      expect(
        await screen.findByText('Couldn’t load this address. Please try again.')
      ).toBeInTheDocument()
      expect(screen.queryByText('Address not found.')).toBeNull()

      serve({ mode: 'ALIAS', redirect: 'bob@example.com' })
      await user.click(screen.getByRole('button', { name: 'Retry' }))

      expect(await screen.findByText('→ bob@example.com')).toBeInTheDocument()
      expect(nav.router.push).not.toHaveBeenCalled()
    })
  })

  describe("an admin looking at someone else's address", () => {
    it('gets a read-only summary with a link to the owner, and nothing to change or delete', async () => {
      await showAddress(
        {
          mode: 'ALIAS',
          redirect: 'bob@example.com',
          silentPaymentAddress: 'sp1qowner'
        },
        { isOwner: false, silentPaymentsEnabled: true }
      )

      expect(
        screen.getByText(/Viewing another user’s address \(read-only\)/)
      ).toBeInTheDocument()
      expect(
        screen.getByRole('link', {
          name: `View user profile for ${truncateNpub(OWNER)}`
        })
      ).toHaveAttribute('href', `/admin/users/${OWNER}`)
      expect(screen.getByText('bob@example.com')).toBeInTheDocument()

      expect(screen.queryByRole('button', { name: 'Switch' })).toBeNull()
      expect(screen.queryByRole('tab', { name: 'Recent invoices' })).toBeNull()
      expect(screen.queryByRole('tab', { name: 'Danger' })).toBeNull()
      // The published value is shown, the form that changes it is not.
      expect(screen.getByText('sp1qowner')).toBeInTheDocument()
      expect(screen.queryByLabelText('Silent payment address')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
      expect(screen.queryByLabelText('Polygon address')).toBeNull()
    })

    it('cannot reach the delete action through a ?tab=danger link', async () => {
      nav.search = 'tab=danger'
      await showAddress({}, { isOwner: false })

      expect(screen.getByRole('tab', { name: 'Setup' })).toHaveAttribute(
        'aria-selected',
        'true'
      )
      expect(
        screen.queryByRole('button', { name: 'Delete address' })
      ).toBeNull()
    })

    it('names the wallet a custom-wallet address pays into', async () => {
      await showAddress(
        { mode: 'CUSTOM_NWC', remoteWalletId: TREASURY.id },
        { isOwner: false, wallets: [TREASURY] }
      )

      expect(screen.getByText('Custom wallet')).toBeInTheDocument()
      expect(screen.getByText('Treasury')).toBeInTheDocument()
      expect(
        screen.queryByRole('link', { name: /View remote wallet/ })
      ).toBeNull()
    })

    it('says so when a custom-wallet address has no wallet, and when the owner is unknown', async () => {
      await showAddress(
        { mode: 'CUSTOM_NWC' },
        { isOwner: false, ownerPubkey: undefined }
      )

      expect(screen.getByText('No wallet linked')).toBeInTheDocument()
      expect(screen.getByText('unknown')).toBeInTheDocument()
      expect(
        screen.queryByRole('link', { name: /View user profile/ })
      ).toBeNull()
    })

    it('does not show the pending proxy balance of an address it does not own', async () => {
      await showAddress(
        { mode: 'PROXY_ALIAS', redirect: 'bob@example.com' },
        { isOwner: false, deferredProxyEnabled: true }
      )

      expect(screen.getByText('Deferred proxy')).toBeInTheDocument()
      expect(screen.queryByText(/Pending proxy balance/)).toBeNull()
    })
  })

  it('treats a response without isOwner as the owner’s own address', async () => {
    await showAddress({}, { isOwner: undefined })

    expect(screen.getByRole('button', { name: 'Switch' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Danger' })).toBeInTheDocument()
    expect(screen.queryByText(/read-only/)).toBeNull()
  })

  describe('changing where payments go', () => {
    it('keeps Save disabled until the mode differs from what is stored', async () => {
      await showAddress({ mode: 'ALIAS', redirect: 'bob@example.com' })
      const puts = acceptWrites()
      const user = userEvent.setup()
      await openModeForm(user)

      expect(saveButton()).toBeDisabled()
      await user.click(screen.getByRole('radio', { name: /Idle/ }))
      expect(saveButton()).toBeEnabled()
      await user.click(screen.getByRole('radio', { name: /Alias/ }))
      expect(saveButton()).toBeDisabled()
      expect(puts).toHaveLength(0)
    })

    it('disables an address with one PUT and shows the new mode once it is stored', async () => {
      await showAddress({ mode: 'ALIAS', redirect: 'bob@example.com' })
      const puts = acceptWrites()
      const probes = respond('post', PROBE, probeResult())
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Idle/ }))
      await user.click(saveButton())

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({
        mode: 'IDLE',
        redirect: null,
        remoteWalletId: null
      })
      // Collapsed again, on the stored mode.
      expect(
        await screen.findByRole('button', { name: 'Switch' })
      ).toBeInTheDocument()
      expect(screen.getByText('Idle')).toBeInTheDocument()
      expect(screen.queryByText('→ bob@example.com')).toBeNull()
      expect(probes).toHaveLength(0)
    })

    it('keeps the edit open and shows the server’s reason when the save is refused', async () => {
      await showAddress({ mode: 'ALIAS', redirect: 'bob@example.com' })
      const puts = respondError('put', PATH, 409, 'Address is locked')
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Idle/ }))
      await user.click(saveButton())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Address is locked')
      )
      expect(puts).toHaveLength(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(screen.getByRole('radio', { name: /Idle/ })).toBeChecked()
      expect(saveButton()).toBeEnabled()
      expect(screen.getByText('→ bob@example.com')).toBeInTheDocument()
    })

    it('throws the edit away on Cancel', async () => {
      await showAddress({ mode: 'ALIAS', redirect: 'bob@example.com' })
      const puts = acceptWrites()
      const user = userEvent.setup()
      await openModeForm(user)
      await user.clear(screen.getByLabelText('Redirect to'))
      await user.type(screen.getByLabelText('Redirect to'), 'carol@example.com')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await openModeForm(user)

      expect(screen.getByLabelText('Redirect to')).toHaveValue(
        'bob@example.com'
      )
      expect(puts).toHaveLength(0)
    })

    it('refuses a redirect that is not a Lightning address before asking the server anything', async () => {
      await showAddress()
      const puts = acceptWrites()
      const probes = respond('post', PROBE, probeResult())
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Alias/ }))

      // Empty: nothing to save yet, and no complaint either.
      expect(saveButton()).toBeDisabled()
      expect(screen.queryByText('Enter a valid Lightning address.')).toBeNull()

      await user.type(screen.getByLabelText('Redirect to'), 'not-an-address')
      expect(
        screen.getByText('Enter a valid Lightning address.')
      ).toBeInTheDocument()
      expect(screen.getByLabelText('Redirect to')).toBeInvalid()
      expect(saveButton()).toBeDisabled()

      await user.type(screen.getByLabelText('Redirect to'), '{Enter}')
      await settle()
      expect(probes).toHaveLength(0)
      expect(puts).toHaveLength(0)
    })

    it('probes an alias target and saves it, lower-cased, when every check passes', async () => {
      await showAddress()
      const puts = acceptWrites()
      const probes = respond('post', PROBE, probeResult())
      const user = userEvent.setup()
      await chooseAlias(user, 'Bob@Example.COM')
      await user.click(saveButton())

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(probes).toHaveLength(1)
      expect(probes[0].body).toEqual({ address: 'bob@example.com' })
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({
        mode: 'ALIAS',
        redirect: 'bob@example.com',
        remoteWalletId: null
      })
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: 'Validate alias address' })
        ).toBeNull()
      )
      expect(await screen.findByText('→ bob@example.com')).toBeInTheDocument()
    })

    it('does not save an alias whose target fails LUD-16', async () => {
      await showAddress()
      const puts = acceptWrites()
      respond('post', PROBE, probeResult({ lud16: false }))
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      expect(
        await within(dialog).findByText(
          'LUD-16 did not pass, so this alias cannot be saved.'
        )
      ).toBeInTheDocument()
      expect(within(dialog).getByText('lud16 is missing')).toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledWith(
        'Alias target failed LUD-16 validation'
      )
      expect(
        within(dialog).queryByRole('button', { name: 'Save alias' })
      ).toBeNull()

      await user.click(
        within(dialog).getAllByRole('button', { name: 'Close' })[0]
      )
      await settle()
      expect(puts).toHaveLength(0)
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('waits for a second confirmation when the target lacks optional capabilities', async () => {
      await showAddress()
      const puts = acceptWrites()
      const probes = respond(
        'post',
        PROBE,
        probeResult({ lud21: false, nip57: false })
      )
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      expect(
        await within(dialog).findByText(
          'LUD-16 passed. The optional capability warnings above will not block forwarding.'
        )
      ).toBeInTheDocument()
      expect(within(dialog).getByText('nip57 is missing')).toBeInTheDocument()
      await settle()
      expect(puts).toHaveLength(0)

      await user.click(
        within(dialog).getByRole('button', { name: 'Save alias' })
      )

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({
        mode: 'ALIAS',
        redirect: 'bob@example.com',
        remoteWalletId: null
      })
      expect(probes).toHaveLength(1)
    })

    it('saves nothing when the capability warnings are declined', async () => {
      await showAddress()
      const puts = acceptWrites()
      respond('post', PROBE, probeResult({ lud21: false }))
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      await user.click(
        await within(dialog).findByRole('button', { name: 'Cancel' })
      )

      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: 'Validate alias address' })
        ).toBeNull()
      )
      await settle()
      expect(puts).toHaveLength(0)
      // The edit is still there to correct.
      expect(screen.getByLabelText('Redirect to')).toHaveValue(
        'bob@example.com'
      )
    })

    it('cannot be dismissed while the probe is still running', async () => {
      await showAddress()
      const puts = acceptWrites()
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      server.use(
        http.post(`*${PROBE}`, async () => {
          await gate
          return HttpResponse.json(probeResult())
        })
      )
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      expect(
        within(dialog).getByText('Checking the alias target…')
      ).toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(
        screen.getByRole('dialog', { name: 'Validate alias address' })
      ).toBeInTheDocument()
      expect(puts).toHaveLength(0)

      release()
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
    })

    it('does not save an alias when the probe itself fails', async () => {
      await showAddress()
      const puts = acceptWrites()
      respondError('post', PROBE, 502, 'Probe upstream timed out')
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      expect(
        await within(dialog).findByText('Probe upstream timed out')
      ).toBeInTheDocument()
      expect(
        within(dialog).getAllByText('Not checked because the probe failed.')
      ).toHaveLength(3)
      expect(toast.error).toHaveBeenCalledWith('Probe upstream timed out')
      await settle()
      expect(puts).toHaveLength(0)
    })

    it('offers a retry that does not probe again when the save fails after a clean probe', async () => {
      await showAddress()
      const failed = respondError('put', PATH, 500, 'Database unavailable')
      const probes = respond('post', PROBE, probeResult())
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())

      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      expect(
        await within(dialog).findByText(
          'Validation passed, but the save did not complete. You can try again.'
        )
      ).toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledWith('Database unavailable')
      expect(failed).toHaveLength(1)

      const puts = acceptWrites()
      await user.click(
        within(dialog).getByRole('button', { name: 'Save alias' })
      )

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
      expect(probes).toHaveLength(1)
    })

    it('keeps the warning dialog open with the reason when the confirmed save is refused', async () => {
      await showAddress()
      const puts = respondError('put', PATH, 403, 'Not your address')
      respond('post', PROBE, probeResult({ nip57: false }))
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(saveButton())
      const dialog = await screen.findByRole('dialog', {
        name: 'Validate alias address'
      })
      await user.click(
        await within(dialog).findByRole('button', { name: 'Save alias' })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Not your address')
      )
      expect(puts).toHaveLength(1)
      expect(
        await within(dialog).findByRole('button', { name: 'Save alias' })
      ).toBeEnabled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('offers the deferred proxy only where the operator enabled it, and saves it without an alias probe', async () => {
      await showAddress({}, { deferredProxyEnabled: true })
      const puts = acceptWrites()
      const probes = respond('post', PROBE, probeResult())
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Deferred proxy/ }))
      await user.type(screen.getByLabelText('Redirect to'), 'bob@example.com')
      await user.click(saveButton())

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({
        mode: 'PROXY_ALIAS',
        redirect: 'bob@example.com',
        remoteWalletId: null
      })
      expect(probes).toHaveLength(0)
      // The proxy's queue appears under the mode that now creates it.
      expect(
        await screen.findByText('Pending proxy balance for bob@example.com')
      ).toBeInTheDocument()
    })

    it('sends custom-wallet payments to the wallet picked from the list', async () => {
      await showAddress({}, { wallets: [TREASURY, MAIN, RETIRED] })
      const puts = acceptWrites()
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Custom wallet/ }))

      expect(screen.getByText('Pick a wallet to continue.')).toBeInTheDocument()
      expect(saveButton()).toBeDisabled()

      await user.click(screen.getByRole('combobox', { name: 'Use wallet' }))
      expect(
        await screen.findByRole('option', {
          name: 'Retired (primary) — disabled'
        })
      ).toHaveAttribute('aria-disabled', 'true')
      await user.click(screen.getByRole('option', { name: 'Treasury' }))
      await user.click(saveButton())

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: TREASURY.id
      })
      expect(
        await screen.findByRole('link', { name: 'View remote wallet Treasury' })
      ).toHaveAttribute('href', `/admin/remote-wallets/${TREASURY.id}`)
    })

    it('selects the wallet just connected from the picker', async () => {
      await showAddress({}, { wallets: [TREASURY] })
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Custom wallet/ }))
      await user.click(screen.getByRole('combobox', { name: 'Use wallet' }))
      await user.click(
        await screen.findByRole('option', { name: 'Connect new wallet' })
      )

      // The new wallet exists; the address row itself is untouched.
      stored = {
        ...stored,
        wallets: [TREASURY, { ...TREASURY, id: 'w-new', name: 'Fresh wallet' }]
      }
      await user.click(
        await screen.findByRole('button', { name: 'Finish connecting' })
      )

      await waitFor(() =>
        expect(
          screen.getByRole('combobox', { name: 'Use wallet' })
        ).toHaveTextContent('Fresh wallet')
      )
    })

    it('keeps an unsaved edit when the unchanged address is refetched in the background', async () => {
      await showAddress()
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')

      const gets = respond('get', PATH, () => stored)
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(gets).toHaveLength(1))
      await settle()

      expect(screen.getByRole('radio', { name: /Alias/ })).toBeChecked()
      expect(screen.getByLabelText('Redirect to')).toHaveValue(
        'bob@example.com'
      )
    })

    it('keeps an unsaved edit when something else of the address was saved', async () => {
      await showAddress()
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')

      store({ silentPaymentAddress: 'sp1qnew' })
      const gets = respond('get', PATH, () => stored)
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(gets).toHaveLength(1))
      await settle()

      expect(screen.getByLabelText('Redirect to')).toHaveValue(
        'bob@example.com'
      )
    })

    it('follows the address when its mode was changed somewhere else', async () => {
      await showAddress()
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')

      store({ mode: 'ALIAS', redirect: 'eve@example.com' })
      const gets = respond('get', PATH, () => stored)
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(gets).toHaveLength(1))

      await waitFor(() =>
        expect(screen.getByLabelText('Redirect to')).toHaveValue(
          'eve@example.com'
        )
      )
    })

    it('has nothing left to save after saving Idle with an alias typed and left', async () => {
      await showAddress({ mode: 'IDLE' })
      const puts = acceptWrites()
      const user = userEvent.setup()
      await chooseAlias(user, 'bob@example.com')
      await user.click(screen.getByRole('radio', { name: /Idle/ }))
      await user.click(saveButton())
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'))
      expect(puts[0].body).toMatchObject({ mode: 'IDLE', redirect: null })

      await openModeForm(user)
      expect(saveButton()).toBeDisabled()
    })

    it('points to the remote wallets page when there is no wallet to pick', async () => {
      await showAddress()
      const user = userEvent.setup()
      await openModeForm(user)
      await user.click(screen.getByRole('radio', { name: /Custom wallet/ }))

      expect(
        screen.getByRole('link', { name: 'Add one on the Remote wallets page' })
      ).toHaveAttribute('href', '/admin/remote-wallets')
      expect(screen.queryByRole('combobox', { name: 'Use wallet' })).toBeNull()
      expect(saveButton()).toBeDisabled()
    })
  })

  describe('arriving with a configure link', () => {
    it('opens the form on the primary usable wallet for ?configure=wallet, skipping a disabled one', async () => {
      nav.search = 'configure=wallet'
      await showAddress({}, { wallets: [RETIRED, TREASURY, MAIN] })
      const puts = acceptWrites()
      const user = userEvent.setup()

      expect(
        await screen.findByRole('radio', { name: /Custom wallet/ })
      ).toBeChecked()
      expect(
        screen.getByRole('combobox', { name: 'Use wallet' })
      ).toHaveTextContent('Main (primary)')
      // Nothing is written until the owner saves.
      await settle()
      expect(puts).toHaveLength(0)

      await user.click(saveButton())
      await waitFor(() => expect(puts).toHaveLength(1))
      expect(puts[0].body).toEqual({
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: MAIN.id
      })
    })

    it('opens the form on an empty wallet choice when every wallet is disabled', async () => {
      nav.search = 'mode=custom-wallet'
      await showAddress({}, { wallets: [RETIRED] })

      expect(
        await screen.findByRole('radio', { name: /Custom wallet/ })
      ).toBeChecked()
      expect(screen.getByText('Pick a wallet to continue.')).toBeInTheDocument()
      expect(saveButton()).toBeDisabled()
    })

    it('puts the focus on the wallet picker for ?focus=wallet', async () => {
      nav.search = 'focus=wallet'
      await showAddress({}, { wallets: [MAIN] })

      await waitFor(() =>
        expect(
          screen.getByRole('combobox', { name: 'Use wallet' })
        ).toHaveFocus()
      )
    })

    it('opens the form on the alias redirect for ?configure=redirect, with the field focused', async () => {
      nav.search = 'configure=redirect'
      await showAddress(
        { mode: 'CUSTOM_NWC', remoteWalletId: TREASURY.id },
        {
          wallets: [TREASURY]
        }
      )

      expect(await screen.findByRole('radio', { name: /Alias/ })).toBeChecked()
      await waitFor(() =>
        expect(screen.getByLabelText('Redirect to')).toHaveFocus()
      )
      expect(saveButton()).toBeDisabled()
    })
  })

  describe('other ways to get paid', () => {
    it('publishes a silent payment address to the address’s own endpoint', async () => {
      await showAddress({}, { silentPaymentsEnabled: true })
      const puts = respond('put', `${PATH}/silent-payment`, () => {
        store({ silentPaymentAddress: 'sp1qnew' })
        return { username: 'alice', silentPaymentAddress: 'sp1qnew' }
      })
      const user = userEvent.setup()
      await user.type(
        screen.getByLabelText('Silent payment address'),
        'sp1qnew'
      )
      await user.click(screen.getAllByRole('button', { name: 'Publish' })[0])

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'Silent payment address published'
        )
      )
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({ address: 'sp1qnew' })
      // The stored value comes back as the BIP-353 name payers type.
      expect(
        await screen.findByLabelText('Silent payment address')
      ).toHaveValue('sp1qnew')
      expect(screen.getAllByText('₿alice@example.com').length).toBeGreaterThan(
        1
      )
    })

    it('explains that silent payments and BOLT12 offers are off on this instance instead of offering a form', async () => {
      await showAddress()

      expect(
        screen.getByText(/operator hasn't turned on silent payments/)
      ).toBeInTheDocument()
      expect(
        screen.getByText(/operator hasn't turned on BOLT12 offers/)
      ).toBeInTheDocument()
      expect(screen.queryByLabelText('Silent payment address')).toBeNull()
      expect(screen.queryByLabelText('BOLT12 offer')).toBeNull()
      // USDT needs no operator switch.
      expect(screen.getByLabelText('Polygon address')).toBeInTheDocument()
    })

    it('publishes a BOLT12 offer and shows the server’s reason when it is refused', async () => {
      await showAddress({}, { bolt12OffersEnabled: true })
      const puts = respondError(
        'put',
        `${PATH}/bolt12-offer`,
        400,
        'Not a BOLT12 offer'
      )
      const user = userEvent.setup()
      await user.type(screen.getByLabelText('BOLT12 offer'), 'lno1bad')
      await user.click(screen.getAllByRole('button', { name: 'Publish' })[1])

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Not a BOLT12 offer')
      )
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({ address: 'lno1bad' })
      expect(toast.success).not.toHaveBeenCalled()
      expect(screen.getByLabelText('BOLT12 offer')).toHaveValue('lno1bad')
    })

    it('removes the USDT address with one DELETE', async () => {
      await showAddress({ usdtPolygonAddress: '0xabc' })
      const deletes = respond('delete', `${PATH}/usdt-polygon`, () => {
        store({ usdtPolygonAddress: null })
        return { username: 'alice', usdtPolygonAddress: null }
      })
      const user = userEvent.setup()
      expect(screen.getByLabelText('Polygon address')).toHaveValue('0xabc')
      await user.click(screen.getByRole('button', { name: 'Remove' }))

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('USDT address removed')
      )
      expect(deletes).toHaveLength(1)
      expect(deletes[0].body).toBeNull()
      await waitFor(() =>
        expect(screen.getByLabelText('Polygon address')).toHaveValue('')
      )
      expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    })
  })

  describe('deleting the address', () => {
    async function openDanger(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole('tab', { name: 'Danger' }))
      await user.click(screen.getByRole('button', { name: 'Delete address' }))
      return screen.findByRole('alertdialog', {
        name: 'Delete alice@example.com?'
      })
    }

    it('asks first, and deletes nothing when the question is declined', async () => {
      await showAddress()
      const deletes = respond('delete', PATH, { success: true })
      const user = userEvent.setup()
      const dialog = await openDanger(user)

      await settle()
      expect(deletes).toHaveLength(0)

      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await settle()
      expect(deletes).toHaveLength(0)
      expect(nav.router.push).not.toHaveBeenCalled()
    })

    it('deletes once on confirmation and returns to the list', async () => {
      await showAddress()
      const deletes = respond('delete', PATH, {
        success: true,
        username: 'alice'
      })
      const user = userEvent.setup()
      const dialog = await openDanger(user)
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(nav.router.push).toHaveBeenCalledWith('/admin/addresses')
      )
      expect(deletes).toHaveLength(1)
      expect(toast.success).toHaveBeenCalledWith('Address deleted')
    })

    it('stays on the page with the server’s reason when the delete is refused', async () => {
      await showAddress()
      const deletes = respondError(
        'delete',
        PATH,
        409,
        'Address has pending forwards'
      )
      const user = userEvent.setup()
      const dialog = await openDanger(user)
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Address has pending forwards')
      )
      expect(deletes).toHaveLength(1)
      expect(nav.router.push).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  describe('tabs', () => {
    it('lands on the tab named in the URL and shows forwarding activity for a proxy address', async () => {
      nav.search = 'tab=invoices'
      await showAddress(
        { mode: 'PROXY_ALIAS', redirect: 'bob@example.com' },
        { deferredProxyEnabled: true }
      )

      expect(screen.getByText('Invoices of alice')).toBeInTheDocument()
      expect(screen.getByText('Forwarding activity')).toBeInTheDocument()
    })

    it('falls back to Setup for a tab name it does not know', async () => {
      nav.search = 'tab=billing'
      await showAddress()

      expect(screen.getByRole('tab', { name: 'Setup' })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    })

    it('writes the open tab to the URL, keeping other parameters, and drops it for Setup', async () => {
      nav.search = 'ref=list'
      await showAddress()
      const user = userEvent.setup()

      await user.click(screen.getByRole('tab', { name: 'Danger' }))
      expect(nav.router.replace).toHaveBeenLastCalledWith(
        '?ref=list&tab=danger',
        { scroll: false }
      )

      await user.click(screen.getByRole('tab', { name: 'Setup' }))
      expect(nav.router.replace).toHaveBeenLastCalledWith('?ref=list', {
        scroll: false
      })
    })
  })
})
