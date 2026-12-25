import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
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
  usePathname: () => '/wallet/settings/cards'
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { CardsScreen } from '@/components/wallet/settings/cards-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'

const CARDS = '/api/wallet/cards'
const CREATED = '2026-01-05T12:00:00.000Z'

interface ApiCard {
  id: string
  title?: string
  design: {
    id: string
    description: string | null
    imageUrl: string | null
    createdAt: string
  } | null
  ntag424: null
  createdAt: string
  remoteWalletId?: string | null
  defaultRemoteWalletId?: string | null
  blocked?: boolean
  disabled?: boolean
}

function card(id: string, over: Partial<ApiCard> = {}): ApiCard {
  return {
    id,
    design: null,
    ntag424: null,
    createdAt: CREATED,
    remoteWalletId: 'w1',
    defaultRemoteWalletId: 'w1',
    ...over
  }
}

const COFFEE = card('c-coffee', { title: 'Coffee card' })
const PAUSED = card('c-paused', { title: 'Backup', disabled: true })
const BLOCKED = card('c-blocked', {
  title: 'Old card',
  blocked: true,
  remoteWalletId: null
})
const UNLINKED = card('c-travel', {
  title: 'Travel card',
  remoteWalletId: null
})

/** The card's own block on screen, found by the name in its heading. */
function row(name: string) {
  const found = screen
    .getAllByRole('article')
    .find(article => within(article).queryByRole('heading', { name }))
  if (!found) throw new Error(`No card named "${name}" on screen`)
  return within(found)
}

/** A request the test answers by hand, to look at the screen while it is in flight. */
function gated(path: string, reply: () => unknown) {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const bodies: unknown[] = []
  server.use(
    http.patch(`*${path}`, async ({ request }) => {
      bodies.push(await request.json())
      await gate
      return HttpResponse.json(reply() as Record<string, unknown>)
    })
  )
  return { release, bodies }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  vi.clearAllMocks()
  respond('get', '/api/users/me', { cardBalanceShared: true })
})

describe('CardsScreen — the list', () => {
  it('shows a placeholder while the cards load, then the cards', async () => {
    respond('get', CARDS, [COFFEE])
    render(<CardsScreen />)

    expect(
      screen.getByRole('region', { name: 'Loading cards' })
    ).toBeInTheDocument()

    expect(
      await screen.findByRole('heading', { name: 'Coffee card' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Loading cards' })).toBeNull()
  })

  it('keeps the cards on screen when a later read fails', async () => {
    respond('get', CARDS, [COFFEE])
    render(<CardsScreen />)
    const name = await screen.findByRole('heading', { name: 'Coffee card' })

    const failed = respondError('get', CARDS, 500, 'Database unavailable')
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(failed).toHaveLength(1))
    await settle()

    expect(name).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('says there are no cards yet and offers no balance setting for none', async () => {
    respond('get', CARDS, [])
    render(<CardsScreen />)

    expect(
      await screen.findByRole('heading', { name: 'No cards yet' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('Cards paired to your wallet will appear here.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Manage cards' })).toHaveAttribute(
      'href',
      '/admin/cards'
    )
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('reports a failed load and recovers on retry', async () => {
    let healthy = false
    const reads: string[] = []
    server.use(
      http.get(`*${CARDS}`, () => {
        reads.push('get')
        return healthy
          ? HttpResponse.json([COFFEE])
          : HttpResponse.json(
              { error: { message: 'Database unavailable', code: 'ERROR' } },
              { status: 500 }
            )
      })
    )
    render(<CardsScreen />)

    expect(
      await screen.findByRole('heading', { name: 'Cards unavailable' })
    ).toBeInTheDocument()
    expect(screen.getByText('Try again in a moment.')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).toBeNull()

    healthy = true
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { name: 'Coffee card' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Cards unavailable' })
    ).toBeNull()
    expect(reads).toHaveLength(2)
  })

  it('lists usable cards first, then paused, then blocked, each with its status', async () => {
    const anonymous = card('abcdef1234567890')
    respond('get', CARDS, [BLOCKED, PAUSED, COFFEE, anonymous])
    render(<CardsScreen />)

    await screen.findByRole('heading', { name: 'Coffee card' })
    expect(
      within(screen.getByRole('region', { name: 'Available cards' }))
        .getAllByRole('heading')
        .map(heading => heading.textContent)
    ).toEqual(['Card', 'Coffee card', 'Backup', 'Old card'])

    expect(
      row('Coffee card').getByLabelText('Card status: Active')
    ).toBeVisible()
    expect(row('Backup').getByLabelText('Card status: Disabled')).toBeVisible()
    expect(row('Old card').getByLabelText('Card status: Blocked')).toBeVisible()
    // An unnamed card is told apart by a shortened id.
    expect(row('Card').getByText('abcdef...7890')).toBeInTheDocument()
  })

  it('names a card after its design when it has no title of its own', async () => {
    respond('get', CARDS, [
      card('c-design', {
        design: {
          id: 'd1',
          description: 'Halving 2028',
          imageUrl: 'https://cdn.example/halving.png',
          createdAt: CREATED
        }
      })
    ])
    render(<CardsScreen />)

    expect(
      await screen.findByRole('heading', { name: 'Halving 2028' })
    ).toBeInTheDocument()
    expect(
      row('Halving 2028').getByRole('switch', { name: 'Disable Halving 2028' })
    ).toBeChecked()
  })

  it('offers the checkout balance setting once there is a card', async () => {
    respond('get', CARDS, [COFFEE])
    render(<CardsScreen />)

    expect(
      await screen.findByRole('switch', { name: 'Show balance at checkout' })
    ).toBeInTheDocument()
  })

  it('shows a card paired from another device without a reload', async () => {
    let cards = [COFFEE]
    respond('get', CARDS, () => cards)
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Coffee card' })

    cards = [COFFEE, UNLINKED]
    act(() => bumpSSEVersions(['cards:updated']))

    expect(
      await screen.findByRole('heading', { name: 'Travel card' })
    ).toBeInTheDocument()
  })

  it('goes back to the previous screen', async () => {
    respond('get', CARDS, [])
    render(<CardsScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.back).toHaveBeenCalledTimes(1)
  })
})

describe('CardsScreen — pausing tap payments', () => {
  it('pauses a card at once, locks its switch while saving, then reloads the list', async () => {
    let cards = [COFFEE]
    const reads = respond('get', CARDS, () => cards)
    const patch = gated(`${CARDS}/c-coffee`, () => {
      cards = [{ ...COFFEE, disabled: true }]
      return cards[0]
    })
    const user = userEvent.setup()
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Coffee card' })

    await user.click(
      row('Coffee card').getByRole('switch', { name: 'Disable Coffee card' })
    )

    const saving = row('Coffee card').getByRole('switch', {
      name: 'Enable Coffee card'
    })
    expect(saving).not.toBeChecked()
    expect(saving).toBeDisabled()
    expect(
      row('Coffee card').getByLabelText('Card status: Disabled')
    ).toBeVisible()
    await user.click(saving)

    patch.release()
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Coffee card disabled')
    )
    expect(patch.bodies).toEqual([{ enabled: false }])
    await waitFor(() => expect(reads).toHaveLength(2))
    const paused = row('Coffee card').getByRole('switch', {
      name: 'Enable Coffee card'
    })
    await waitFor(() => expect(paused).toBeEnabled())
    expect(paused).not.toBeChecked()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('resumes a paused card as its owner', async () => {
    respond('get', CARDS, [PAUSED])
    const patches = respond('patch', `${CARDS}/c-paused`, {
      ...PAUSED,
      disabled: false
    })
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Backup' })

    await userEvent.click(screen.getByRole('switch', { name: 'Enable Backup' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Backup enabled')
    )
    expect(patches).toEqual([
      {
        method: 'PATCH',
        path: `${CARDS}/c-paused`,
        body: { enabled: true },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(row('Backup').getByLabelText('Card status: Active')).toBeVisible()
  })

  it('puts the switch back and shows the server message when the change is refused', async () => {
    const reads = respond('get', CARDS, [COFFEE])
    respondError('patch', `${CARDS}/c-coffee`, 409, 'Card was blocked')
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Coffee card' })

    await userEvent.click(
      screen.getByRole('switch', { name: 'Disable Coffee card' })
    )

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Card was blocked')
    )
    const restored = screen.getByRole('switch', { name: 'Disable Coffee card' })
    expect(restored).toBeChecked()
    expect(restored).toBeEnabled()
    expect(
      row('Coffee card').getByLabelText('Card status: Active')
    ).toBeVisible()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(reads).toHaveLength(1)
  })

  it('puts the switch back when the network drops', async () => {
    respond('get', CARDS, [COFFEE])
    respondNetworkFailure('patch', `${CARDS}/c-coffee`)
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Coffee card' })

    await userEvent.click(
      screen.getByRole('switch', { name: 'Disable Coffee card' })
    )

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    expect(
      screen.getByRole('switch', { name: 'Disable Coffee card' })
    ).toBeChecked()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('leaves the other cards usable while one is saving', async () => {
    respond('get', CARDS, [COFFEE, PAUSED])
    const patch = gated(`${CARDS}/c-coffee`, () => COFFEE)
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Coffee card' })

    await userEvent.click(
      screen.getByRole('switch', { name: 'Disable Coffee card' })
    )

    expect(screen.getByRole('switch', { name: 'Enable Backup' })).toBeEnabled()
    patch.release()
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
  })

  it('never lets a blocked card be switched back on', async () => {
    const patches = respond('patch', `${CARDS}/c-blocked`, BLOCKED)
    respond('get', CARDS, [BLOCKED])
    const user = userEvent.setup()
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Old card' })

    const toggle = screen.getByRole('switch', { name: 'Enable Old card' })
    expect(toggle).toBeDisabled()
    expect(toggle).not.toBeChecked()
    await user.click(toggle)

    expect(patches).toHaveLength(0)
    // Nor is it offered a wallet, though it has none.
    expect(
      screen.queryByRole('button', { name: 'Link to this wallet' })
    ).toBeNull()
  })
})

describe('CardsScreen — linking a card to the primary wallet', () => {
  const linkButton = () =>
    row('Travel card').getByRole('button', { name: 'Link to this wallet' })

  it('only offers the link to a card that spends from somewhere else', async () => {
    respond('get', CARDS, [
      COFFEE,
      UNLINKED,
      card('c-nowallet', {
        title: 'No wallet yet',
        remoteWalletId: null,
        defaultRemoteWalletId: null
      })
    ])
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Travel card' })

    expect(linkButton()).toBeEnabled()
    expect(
      row('Coffee card').queryByRole('button', { name: 'Link to this wallet' })
    ).toBeNull()
    expect(
      row('No wallet yet').queryByRole('button', {
        name: 'Link to this wallet'
      })
    ).toBeNull()
  })

  it('links the card, cannot be pressed twice, and drops the offer once linked', async () => {
    let cards = [UNLINKED]
    const reads = respond('get', CARDS, () => cards)
    const patch = gated(`${CARDS}/c-travel`, () => {
      cards = [{ ...UNLINKED, remoteWalletId: 'w1' }]
      return cards[0]
    })
    const user = userEvent.setup()
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Travel card' })

    await user.click(linkButton())

    // The offer goes away the moment it is taken, so it cannot be taken twice.
    expect(
      screen.queryByRole('button', { name: 'Link to this wallet' })
    ).toBeNull()

    patch.release()
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Travel card linked to this wallet'
      )
    )
    expect(patch.bodies).toEqual([{ linkDefaultWallet: true }])
    await waitFor(() => expect(reads).toHaveLength(2))
    expect(
      screen.queryByRole('button', { name: 'Link to this wallet' })
    ).toBeNull()
  })

  it('offers the link again and shows the server message when linking fails', async () => {
    respond('get', CARDS, [UNLINKED])
    respondError(
      'patch',
      `${CARDS}/c-travel`,
      409,
      'Primary wallet is disabled'
    )
    render(<CardsScreen />)
    await screen.findByRole('heading', { name: 'Travel card' })

    await userEvent.click(linkButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Primary wallet is disabled'
      )
    )
    expect(linkButton()).toBeEnabled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })
})
