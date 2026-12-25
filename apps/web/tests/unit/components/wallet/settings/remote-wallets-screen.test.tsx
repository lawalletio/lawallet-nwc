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
  back: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: mocks.back }),
  usePathname: () => '/wallet/settings/remote-wallets'
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { RemoteWalletsScreen } from '@/components/wallet/settings/remote-wallets-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'

const LIST = '/api/remote-wallets'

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

const MAIN = wallet('w-main', 'Zeta main', { isDefault: true })
const ALPHA = wallet('w-alpha', 'Alpha')
const POCKET = wallet('w-pocket', 'Pocket', { provider: 'lncurl' })
const BETA = wallet('w-beta', 'Beta', { status: 'DISABLED' })

/** The wallet's own block on screen, found by the name in its heading. */
function row(name: string) {
  const found = screen
    .getAllByRole('article')
    .find(article => within(article).queryByRole('heading', { name }))
  if (!found) throw new Error(`No wallet named "${name}" on screen`)
  return within(found)
}

/** A PATCH the test answers by hand, to look at the screen while it is in flight. */
function gated(path: string, reply: () => RemoteWalletData) {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const bodies: unknown[] = []
  server.use(
    http.patch(`*${path}`, async ({ request }) => {
      bodies.push(await request.json())
      await gate
      return HttpResponse.json({ ...reply() })
    })
  )
  return { release, bodies }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  vi.clearAllMocks()
  respond('get', '/api/settings', {})
})

describe('RemoteWalletsScreen — the list', () => {
  it('shows a placeholder while the wallets load, then the wallets', async () => {
    respond('get', LIST, [MAIN])
    render(<RemoteWalletsScreen />)

    expect(
      screen.getByRole('region', { name: 'Loading wallets' })
    ).toBeInTheDocument()

    expect(
      await screen.findByRole('heading', { name: 'Zeta main' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Loading wallets' })).toBeNull()
  })

  it('invites the user to connect a first wallet, and nothing else', async () => {
    respond('get', LIST, [])
    render(<RemoteWalletsScreen />)

    expect(
      await screen.findByRole('heading', { name: 'No remote wallets' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('Connect a wallet to send and receive from this device.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeEnabled()
    // A proxy needs a wallet to forward from.
    expect(
      screen.queryByRole('button', { name: 'Create proxy wallet' })
    ).toBeNull()
  })

  it('keeps the wallets, and a wallet being added, when a later read fails', async () => {
    respond('get', LIST, [MAIN])
    render(<RemoteWalletsScreen />)
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add wallet' })
    )
    const dialog = await screen.findByRole('dialog')

    const failed = respondError('get', LIST, 500, 'Database unavailable')
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(failed).toHaveLength(1))
    await settle()

    expect(dialog).toBeInTheDocument()
    expect(screen.queryByText('Wallets unavailable')).toBeNull()
  })

  it('reports a failed load and recovers on retry', async () => {
    let healthy = false
    server.use(
      http.get(`*${LIST}`, () =>
        healthy
          ? HttpResponse.json([MAIN])
          : HttpResponse.json(
              { error: { message: 'Database unavailable', code: 'ERROR' } },
              { status: 500 }
            )
      )
    )
    render(<RemoteWalletsScreen />)

    expect(
      await screen.findByRole('heading', { name: 'Wallets unavailable' })
    ).toBeInTheDocument()
    expect(screen.getByText('Try again in a moment.')).toBeInTheDocument()

    healthy = true
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { name: 'Zeta main' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Wallets unavailable' })
    ).toBeNull()
  })

  it('puts the primary wallet first, then the active ones by name, then the disabled', async () => {
    respond('get', LIST, [BETA, POCKET, ALPHA, MAIN])
    render(<RemoteWalletsScreen />)

    await screen.findByRole('heading', { name: 'Zeta main' })
    expect(
      within(screen.getByRole('region', { name: 'Remote wallets' }))
        .getAllByRole('heading')
        .map(heading => heading.textContent)
    ).toEqual(['Zeta main', 'Alpha', 'Pocket', 'Beta'])
  })

  it('marks the primary wallet and only lets an active, non-primary one take its place', async () => {
    respond('get', LIST, [MAIN, ALPHA, POCKET, BETA])
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Zeta main' })

    expect(row('Zeta main').getByText('Primary')).toBeInTheDocument()
    expect(
      row('Zeta main').queryByRole('button', { name: 'Set primary' })
    ).toBeNull()

    expect(row('Alpha').queryByText('Primary')).toBeNull()
    expect(
      row('Alpha').getByRole('button', { name: 'Set primary' })
    ).toBeEnabled()

    expect(row('Pocket').getByText('LNCurl')).toBeInTheDocument()

    expect(
      row('Beta').queryByRole('button', { name: 'Set primary' })
    ).toBeNull()
    expect(
      row('Beta').getByRole('switch', { name: 'Enable Beta' })
    ).not.toBeChecked()
  })

  it('opens a wallet from its row and says when it last changed', async () => {
    respond('get', LIST, [ALPHA])
    render(<RemoteWalletsScreen />)

    const link = await screen.findByRole('link', { name: /Alpha/ })
    expect(link).toHaveAttribute(
      'href',
      '/wallet/settings/remote-wallets/w-alpha'
    )
    expect(link).toHaveTextContent('NWC · Updated Jan 5')
  })

  it('offers both ways to add a wallet once there is one', async () => {
    respond('get', LIST, [MAIN])
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Zeta main' })

    expect(
      screen.getByRole('button', { name: 'Create proxy wallet' })
    ).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeEnabled()
  })

  it('goes back to the previous screen', async () => {
    respond('get', LIST, [])
    render(<RemoteWalletsScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.back).toHaveBeenCalledTimes(1)
  })
})

describe('RemoteWalletsScreen — changing a wallet', () => {
  it('makes a wallet primary, locks its row while saving, then reloads the list', async () => {
    let wallets = [MAIN, ALPHA]
    const reads = respond('get', LIST, () => wallets)
    const patch = gated(`${LIST}/w-alpha`, () => {
      wallets = [
        { ...MAIN, isDefault: false },
        { ...ALPHA, isDefault: true }
      ]
      return wallets[1]
    })
    const user = userEvent.setup()
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Alpha' })

    const setPrimary = row('Alpha').getByRole('button', { name: 'Set primary' })
    await user.click(setPrimary)

    expect(setPrimary).toBeDisabled()
    expect(
      row('Alpha').getByRole('switch', { name: 'Disable Alpha' })
    ).toBeDisabled()
    // Another wallet is not held up by this one.
    expect(
      row('Zeta main').getByRole('switch', { name: 'Disable Zeta main' })
    ).toBeEnabled()
    await user.click(setPrimary)

    patch.release()
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Alpha is now primary')
    )
    expect(patch.bodies).toEqual([{ isDefault: true }])
    await waitFor(() =>
      expect(row('Alpha').getByText('Primary')).toBeInTheDocument()
    )
    expect(row('Zeta main').queryByText('Primary')).toBeNull()
    expect(
      row('Zeta main').getByRole('button', { name: 'Set primary' })
    ).toBeEnabled()
    expect(reads.length).toBeGreaterThan(1)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('disables a wallet as its owner and shows it disabled after the reload', async () => {
    let wallets = [MAIN, ALPHA]
    respond('get', LIST, () => wallets)
    const patches = respond('patch', `${LIST}/w-alpha`, () => {
      wallets = [MAIN, { ...ALPHA, status: 'DISABLED' }]
      return wallets[1]
    })
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Alpha' })

    await userEvent.click(screen.getByRole('switch', { name: 'Disable Alpha' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Alpha disabled')
    )
    expect(patches).toEqual([
      {
        method: 'PATCH',
        path: `${LIST}/w-alpha`,
        body: { status: 'DISABLED' },
        authorization: `Bearer ${JWT}`
      }
    ])
    const enable = await screen.findByRole('switch', { name: 'Enable Alpha' })
    expect(enable).not.toBeChecked()
    await waitFor(() => expect(enable).toBeEnabled())
    // A disabled wallet cannot be made primary.
    expect(
      row('Alpha').queryByRole('button', { name: 'Set primary' })
    ).toBeNull()
  })

  it('enables a disabled wallet', async () => {
    respond('get', LIST, [MAIN, BETA])
    const patches = respond('patch', `${LIST}/w-beta`, {
      ...BETA,
      status: 'ACTIVE'
    })
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Beta' })

    await userEvent.click(screen.getByRole('switch', { name: 'Enable Beta' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Beta enabled')
    )
    expect(patches.map(r => r.body)).toEqual([{ status: 'ACTIVE' }])
  })

  it('changes nothing and shows the server message when the change is refused', async () => {
    respond('get', LIST, [MAIN, ALPHA])
    respondError(
      'patch',
      `${LIST}/w-alpha`,
      409,
      'This wallet backs your primary address'
    )
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Alpha' })

    await userEvent.click(screen.getByRole('switch', { name: 'Disable Alpha' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'This wallet backs your primary address'
      )
    )
    const toggle = screen.getByRole('switch', { name: 'Disable Alpha' })
    expect(toggle).toBeChecked()
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('keeps the current primary when the network drops while changing it', async () => {
    respond('get', LIST, [MAIN, ALPHA])
    respondNetworkFailure('patch', `${LIST}/w-alpha`)
    render(<RemoteWalletsScreen />)
    await screen.findByRole('heading', { name: 'Alpha' })

    await userEvent.click(
      row('Alpha').getByRole('button', { name: 'Set primary' })
    )

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    expect(row('Zeta main').getByText('Primary')).toBeInTheDocument()
    expect(row('Alpha').queryByText('Primary')).toBeNull()
    await waitFor(() =>
      expect(
        row('Alpha').getByRole('button', { name: 'Set primary' })
      ).toBeEnabled()
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })
})
