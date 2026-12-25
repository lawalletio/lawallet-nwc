import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

import { CreateProxyWalletDialog } from '@/components/wallet/create-proxy-wallet-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'

function wallet(
  id: string,
  name: string,
  over: Partial<RemoteWalletData> = {}
): RemoteWalletData {
  return {
    id,
    name,
    type: 'NWC',
    status: 'ACTIVE',
    isDefault: false,
    createdAt: '2026-01-05T12:00:00.000Z',
    updatedAt: '2026-01-05T12:00:00.000Z',
    diedAt: null,
    provider: null,
    lncurlServerUrl: null,
    ...over
  }
}

const WALLETS = [
  wallet('w-main', 'Main'),
  wallet('w-shop', 'Shop'),
  wallet('w-off', 'Switched off', { status: 'DISABLED' }),
  wallet('w-dead', 'Archived', { status: 'DEAD' }),
  wallet('w-lnd', 'Node', { type: 'LND' })
]
const ACTION = '/api/remote-wallets/w-main/receive-action'

const dialog = () => screen.getByRole('dialog', { name: 'Create proxy wallet' })
const source = () => within(dialog()).getByLabelText('Source wallet')
const destination = () => within(dialog()).getByLabelText('Destination')
const enable = () =>
  within(dialog()).getByRole('button', { name: 'Enable proxy' })

async function open(onChanged = vi.fn(async () => {})) {
  const user = userEvent.setup()
  render(<CreateProxyWalletDialog wallets={WALLETS} onChanged={onChanged} />)
  await user.click(screen.getByRole('button', { name: 'Create proxy wallet' }))
  return { user, onChanged }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  vi.clearAllMocks()
  window.localStorage.clear()
  respond('get', '/api/settings', {})
  respond('get', '/api/remote-wallets', WALLETS)
  respond('get', '/api/users/me', { lightningAddress: 'me@lawallet.io' })
  // The destination field looks the typed address up over NIP-05.
  server.use(
    http.all(
      '*/.well-known/nostr.json',
      () => new HttpResponse(null, { status: 404 })
    )
  )
})

describe('CreateProxyWalletDialog', () => {
  it('only offers wallets that can both receive and forward: active NWC ones', async () => {
    await open()

    expect(
      within(source())
        .getAllByRole('option')
        .map(option => option.textContent)
    ).toEqual(['Select a wallet', 'Main', 'Shop'])
  })

  it('cannot be enabled until a source wallet and a destination are both given', async () => {
    const writes = respond('put', ACTION, {})
    const { user } = await open()

    expect(enable()).toBeDisabled()

    await user.selectOptions(source(), 'Main')
    expect(enable()).toBeDisabled()

    await user.type(destination(), '   ')
    expect(enable()).toBeDisabled()

    await user.type(destination(), 'satoshi@dest.example')
    expect(enable()).toBeEnabled()

    await user.selectOptions(source(), 'Select a wallet')
    expect(enable()).toBeDisabled()
    expect(writes).toHaveLength(0)
  })

  it('forwards everything to the destination with the default fees, then closes and reloads', async () => {
    const writes = respond('put', ACTION, { walletId: 'w-main', enabled: true })
    const { user, onChanged } = await open()

    await user.selectOptions(source(), 'Main')
    await user.type(destination(), '  satoshi@dest.example ')
    await user.click(enable())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Proxy wallet created')
    )
    expect(writes).toEqual([
      {
        method: 'PUT',
        path: ACTION,
        body: {
          feeBps: 50,
          baseFeeSats: 1,
          enabled: true,
          destinations: [
            { address: 'satoshi@dest.example', allocationBps: 10_000 }
          ]
        },
        authorization: `Bearer ${JWT}`
      }
    ])
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('sends the fees the user typed, as basis points and sats', async () => {
    const writes = respond(
      'put',
      '/api/remote-wallets/w-shop/receive-action',
      {}
    )
    const { user } = await open()

    await user.selectOptions(source(), 'Shop')
    await user.type(destination(), 'satoshi@dest.example')
    await user.clear(within(dialog()).getByLabelText('Entry fee (%)'))
    await user.type(within(dialog()).getByLabelText('Entry fee (%)'), '1.25')
    await user.clear(within(dialog()).getByLabelText('Base fee (sats)'))
    await user.type(within(dialog()).getByLabelText('Base fee (sats)'), '5')
    await user.click(enable())

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0].body).toMatchObject({ feeBps: 125, baseFeeSats: 5 })
  })

  it('cannot be submitted twice while it saves', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let writes = 0
    server.use(
      http.put(`*${ACTION}`, async () => {
        writes += 1
        await gate
        return HttpResponse.json({ walletId: 'w-main', enabled: true })
      })
    )
    const { user } = await open()

    await user.selectOptions(source(), 'Main')
    await user.type(destination(), 'satoshi@dest.example')
    await user.click(enable())

    await waitFor(() => expect(enable()).toBeDisabled())
    await user.click(enable())

    release()
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
    expect(writes).toBe(1)
  })

  it('stays open with what was typed and shows the server message when it is refused', async () => {
    respondError('put', ACTION, 400, 'Destination cannot receive payments')
    const { user, onChanged } = await open()

    await user.selectOptions(source(), 'Main')
    await user.type(destination(), 'satoshi@dest.example')
    await user.click(enable())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Destination cannot receive payments'
      )
    )
    expect(dialog()).toBeInTheDocument()
    expect(destination()).toHaveValue('satoshi@dest.example')
    await waitFor(() => expect(enable()).toBeEnabled())
    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('does not report a proxy as created when the network drops', async () => {
    respondNetworkFailure('put', ACTION)
    const { user, onChanged } = await open()

    await user.selectOptions(source(), 'Main')
    await user.type(destination(), 'satoshi@dest.example')
    await user.click(enable())

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    expect(dialog()).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('closes on cancel without saving anything', async () => {
    const writes = respond('put', ACTION, {})
    const { user, onChanged } = await open()

    await user.selectOptions(source(), 'Main')
    await user.type(destination(), 'satoshi@dest.example')
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settle()
    expect(writes).toHaveLength(0)
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('lets the user connect a new wallet from inside the dialog', async () => {
    const { user } = await open()

    await user.click(
      within(dialog()).getByRole('button', { name: 'Connect a wallet' })
    )

    expect(
      await screen.findByRole('dialog', { name: 'Add a wallet' })
    ).toBeInTheDocument()
  })
})
