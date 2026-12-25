import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { withdrawLink as en } from '@/lib/client/i18n/en/withdrawLink'
import {
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle,
  type SeenRequest
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () => {
  const { auth } = await import('@/tests/helpers/client-hooks')
  return {
    useAuth: () => ({
      status: auth.status,
      apiClient: auth.apiClient,
      login: vi.fn()
    })
  }
})

import { ClaimLanding } from '@/components/withdraw-link/claim-landing'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const TOKEN = 'a'.repeat(43)
const CLAIM_PATH = `/api/withdraw-links/claim/${TOKEN}`
const HOUR = 3_600_000

function link(overrides: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    amountSats: 2100,
    description: 'Happy birthday',
    status: 'ACTIVE',
    expiresAt: new Date(now + HOUR).toISOString(),
    serverNow: new Date(now).toISOString(),
    lnurl: 'lnurl1dp68gurn8ghj7testwithdraw',
    ...overrides
  }
}

const WALLETS = [
  { id: 'w-main', name: 'Main wallet', status: 'ACTIVE', isDefault: true }
]

/** Serves the link's status in order; the last one repeats. */
function serveLink(...states: Array<Record<string, unknown>>): SeenRequest[] {
  return respond('get', CLAIM_PATH, seen =>
    link(states[Math.min(seen.length - 1, states.length - 1)])
  )
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets', WALLETS)
})

describe('ClaimLanding · opening a link', () => {
  it('shows the amount, the note, the countdown and the ways to claim, and claims nothing by itself', async () => {
    serveLink({})
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    render(<ClaimLanding token={TOKEN} />)

    expect(await screen.findByText('2,100')).toBeInTheDocument()
    expect(screen.getByText('Someone sent you sats')).toBeInTheDocument()
    expect(screen.getByText('“Happy birthday”')).toBeInTheDocument()
    expect(screen.getByRole('timer')).toHaveTextContent(/^Expires in /)
    expect(screen.getByRole('tab', { name: 'LaWallet' })).toBeInTheDocument()
    expect(
      screen.getByRole('tab', { name: 'Address or invoice' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('tab', { name: 'Other wallet' })
    ).toBeInTheDocument()

    await settle()
    expect(claims).toHaveLength(0)
  })

  it('says the link does not exist when the server does not know the token', async () => {
    respondError(
      'get',
      CLAIM_PATH,
      404,
      'This withdraw link does not exist.',
      'NOT_FOUND'
    )
    render(<ClaimLanding token={TOKEN} />)

    expect(
      await screen.findByRole('heading', { name: 'Link not found' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('Check the link, or ask the sender for a new one.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('offers a retry when the first load fails, and shows the link once it works', async () => {
    const user = userEvent.setup()
    respondError('get', CLAIM_PATH, 500)
    render(<ClaimLanding token={TOKEN} />)

    expect(
      await screen.findByRole('heading', {
        name: 'We couldn’t load this link.'
      })
    ).toBeInTheDocument()
    expect(screen.queryByRole('tab')).toBeNull()

    serveLink({})
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('2,100')).toBeInTheDocument()
    expect(screen.queryByText('We couldn’t load this link.')).toBeNull()
  })

  it.each([
    [
      'already claimed',
      { status: 'PAID' },
      'Already claimed',
      'These sats were already claimed. Each link works only once.'
    ],
    [
      'expired',
      { status: 'EXPIRED' },
      'This link expired',
      'It wasn’t claimed in time. Ask the sender for a new one.'
    ],
    [
      'reclaimed by the sender',
      { status: 'REVOKED' },
      'Link cancelled',
      'The sender took these sats back before anyone claimed them.'
    ]
  ])(
    'explains a link that was %s and offers no way to claim it',
    async (_label, state, title, body) => {
      serveLink(state)
      render(<ClaimLanding token={TOKEN} />)

      expect(
        await screen.findByRole('heading', { name: title })
      ).toBeInTheDocument()
      expect(screen.getByText(body)).toBeInTheDocument()
      expect(screen.queryByRole('tab')).toBeNull()
      expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
      // A link opened already paid is not this visitor's win.
      expect(screen.queryByText('Sats received.')).toBeNull()
    }
  )

  it('treats a link past its expiry on the server clock as expired, whatever the phone clock says', async () => {
    const now = Date.now()
    serveLink({
      status: 'ACTIVE',
      // Still an hour away for this device, already over for the server.
      expiresAt: new Date(now + HOUR).toISOString(),
      serverNow: new Date(now + 2 * HOUR).toISOString()
    })
    render(<ClaimLanding token={TOKEN} />)

    expect(
      await screen.findByRole('heading', { name: 'This link expired' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
  })

  it('shows a claim that is still being paid as not confirmed, with nothing to submit again', async () => {
    serveLink({ status: 'PENDING' })
    render(<ClaimLanding token={TOKEN} />)

    expect(
      await screen.findByText('Payment not confirmed yet')
    ).toBeInTheDocument()
    expect(
      screen.getByText(/this page updates by itself, and you can close it/)
    ).toBeInTheDocument()
    expect(screen.getByText('2,100')).toBeInTheDocument()
    expect(screen.queryByRole('timer')).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
    expect(screen.queryByText(/try again/i)).toBeNull()
  })
})

describe('ClaimLanding · claiming', () => {
  it('celebrates a claim paid into the visitor’s own wallet and links to the wallet', async () => {
    const user = userEvent.setup()
    serveLink({})
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    render(<ClaimLanding token={TOKEN} />)

    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )

    expect(
      await screen.findByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('2,100 sats are on their way to your wallet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open wallet' })).toHaveAttribute(
      'href',
      '/wallet'
    )
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
    expect(claims).toHaveLength(1)
  })

  it('celebrates a claim to an outside address without offering the wallet', async () => {
    const user = userEvent.setup()
    serveLink({})
    respond('post', CLAIM_PATH, { status: 'PAID' })
    render(<ClaimLanding token={TOKEN} />)

    await screen.findByText('2,100')
    await user.click(screen.getByRole('tab', { name: 'Address or invoice' }))
    await user.type(
      screen.getByLabelText('Lightning address or invoice'),
      'alice@example.com'
    )
    await user.click(screen.getByRole('button', { name: 'Claim' }))

    expect(
      await screen.findByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open wallet' })).toBeNull()
  })

  it('says a claim that comes back pending is still being resolved, not that it failed', async () => {
    const user = userEvent.setup()
    serveLink({})
    const claims = respond('post', CLAIM_PATH, { status: 'PENDING' })
    render(<ClaimLanding token={TOKEN} />)

    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )

    expect(
      await screen.findByText('Payment not confirmed yet')
    ).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(
      'You don’t need to do anything'
    )
    // Nothing left to press: the claim cannot be submitted a second time.
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByText(/try again/i)).toBeNull()
    expect(screen.queryByText(/went wrong/i)).toBeNull()
    expect(screen.queryByText('Sats received.')).toBeNull()
    expect(claims).toHaveLength(1)
  })

  it('reloads the link when the server says it expired under the visitor', async () => {
    const user = userEvent.setup()
    const reads = serveLink({}, { status: 'EXPIRED' })
    respondError('post', CLAIM_PATH, 409, 'Expired', 'EXPIRED')
    render(<ClaimLanding token={TOKEN} />)

    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )

    expect(
      await screen.findByRole('heading', { name: 'This link expired' })
    ).toBeInTheDocument()
    expect(reads.length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
  })

  it('does not tell a visitor whose claim lost the race that the sats were received', async () => {
    const user = userEvent.setup()
    serveLink({}, { status: 'PAID' })
    respondError('post', CLAIM_PATH, 409, 'Already claimed', 'ALREADY_CLAIMED')
    render(<ClaimLanding token={TOKEN} />)

    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
    )

    expect(screen.queryByText('Sats received.')).toBeNull()
    expect(
      screen.getByRole('heading', { name: 'Already claimed' })
    ).toBeInTheDocument()
  })
})

describe('ClaimLanding · watching the link', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false
    })
  })

  async function nextPoll() {
    await act(async () => {
      vi.advanceTimersByTime(3000)
      await settle()
    })
  }

  it('turns a pending claim into the celebration once the payment settles', async () => {
    const user = userEvent.setup()
    const reads = serveLink({}, { status: 'PENDING' }, { status: 'PAID' })
    respond('post', CLAIM_PATH, { status: 'PENDING' })
    render(<ClaimLanding token={TOKEN} />)

    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )
    expect(
      await screen.findByText('Payment not confirmed yet')
    ).toBeInTheDocument()

    await nextPoll()
    expect(screen.getByText('Payment not confirmed yet')).toBeInTheDocument()

    await nextPoll()
    expect(
      screen.getByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open wallet' })
    ).toBeInTheDocument()

    // Paid is final: the page stops asking.
    const settledAt = reads.length
    await nextPoll()
    expect(reads).toHaveLength(settledAt)
  })

  it('keeps checking a claim whose answer was lost, and does not say whose the sats are', async () => {
    const user = userEvent.setup()
    serveLink({}, {}, { status: 'PAID' })
    respondNetworkFailure('post', CLAIM_PATH)
    render(<ClaimLanding token={TOKEN} />)
    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )
    expect(await screen.findByText(/we don’t know yet/)).toBeInTheDocument()

    await nextPoll()

    expect(
      screen.getByText(/If it was you, they are in the wallet you chose/)
    ).toBeInTheDocument()
    expect(screen.queryByText('Sats received.')).toBeNull()
  })

  it('does not celebrate somebody else’s claim after its own fell through', async () => {
    const user = userEvent.setup()
    serveLink({}, {}, { status: 'PAID' })
    respond('post', CLAIM_PATH, { status: 'PENDING' })
    render(<ClaimLanding token={TOKEN} />)
    await user.click(
      await screen.findByRole('button', { name: 'Claim 2,100 sats' })
    )
    expect(await screen.findByText(en.pending.title)).toBeInTheDocument()

    await nextPoll()
    expect(screen.getAllByRole('tab').length).toBeGreaterThan(0)
    await nextPoll()

    expect(
      screen.getByRole('heading', { name: 'Already claimed' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Sats received.')).toBeNull()
  })

  it('keeps asking after the countdown ends: a claim may have made it in time', async () => {
    serveLink(
      { expiresAt: new Date(Date.now() + 100).toISOString() },
      { status: 'PAID' }
    )
    render(<ClaimLanding token={TOKEN} />)
    await settle(150)
    act(() => void vi.advanceTimersByTime(1000))
    expect(
      screen.getByRole('heading', { name: 'This link expired' })
    ).toBeInTheDocument()

    await nextPoll()

    expect(screen.queryByText('This link expired')).toBeNull()
    expect(screen.getByText(en.justClaimed.body)).toBeInTheDocument()
  })

  /** Holds the answer to `method` on the link until `release()`. */
  function hold(method: 'get' | 'post', body: object) {
    let release = () => {}
    const held = new Promise<void>(resolve => (release = resolve))
    let asked = false
    server.use(
      http[method](
        `*${CLAIM_PATH}`,
        async () => {
          asked = true
          await held
          return HttpResponse.json(body)
        },
        { once: true }
      )
    )
    return {
      asked: () => asked,
      release: () =>
        act(async () => {
          release()
          await settle()
        })
    }
  }

  it.each([
    ['PAID', {}],
    ['ACTIVE', { expiresAt: new Date(0).toISOString() }]
  ])(
    'waits for its own answer when the link reads %s meanwhile',
    async (status, more) => {
      const user = userEvent.setup()
      serveLink({}, { status, ...more })
      const post = hold('post', { status: 'PAID' })
      render(<ClaimLanding token={TOKEN} />)
      await user.click(
        await screen.findByRole('button', { name: 'Claim 2,100 sats' })
      )

      await nextPoll()
      expect(screen.queryByText('Already claimed')).toBeNull()
      expect(screen.queryByText('This link expired')).toBeNull()

      await post.release()
      expect(
        screen.getByRole('heading', { name: 'Sats received.' })
      ).toBeInTheDocument()
    }
  )

  it('does not let an answer asked for before the claim undo it', async () => {
    const user = userEvent.setup()
    serveLink({})
    respond('post', CLAIM_PATH, { status: 'PAID' })
    render(<ClaimLanding token={TOKEN} />)
    const button = await screen.findByRole('button', {
      name: 'Claim 2,100 sats'
    })
    const poll = hold('get', link())
    await nextPoll()
    expect(poll.asked()).toBe(true)

    await user.click(button)
    expect(
      await screen.findByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()

    await poll.release()
    expect(
      screen.getByRole('heading', { name: 'Sats received.' })
    ).toBeInTheDocument()
  })

  it('stops offering the claim once the link is paid from somewhere else', async () => {
    serveLink({}, { status: 'PAID' })
    render(<ClaimLanding token={TOKEN} />)
    await screen.findByText('2,100')

    expect(screen.getAllByRole('tab').length).toBeGreaterThan(0)

    await nextPoll()

    expect(screen.queryByRole('link', { name: 'Open wallet' })).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    // It may have been anybody.
    expect(screen.queryByText('Sats received.')).toBeNull()
  })

  it('keeps showing the link when a later refresh fails', async () => {
    serveLink({})
    render(<ClaimLanding token={TOKEN} />)
    await screen.findByText('2,100')

    const failed = respondError('get', CLAIM_PATH, 500)
    await nextPoll()

    expect(failed).toHaveLength(1)
    expect(screen.getByText('2,100')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'LaWallet' })).toBeInTheDocument()
    expect(screen.queryByText('We couldn’t load this link.')).toBeNull()
  })

  it('does not poll while the tab is hidden', async () => {
    const reads = serveLink({})
    render(<ClaimLanding token={TOKEN} />)
    await screen.findByText('2,100')
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true
    })

    await nextPoll()

    expect(reads).toHaveLength(1)
  })

  it('stops polling a link that can no longer change', async () => {
    const reads = serveLink({ status: 'REVOKED' })
    render(<ClaimLanding token={TOKEN} />)
    await screen.findByRole('heading', { name: 'Link cancelled' })

    await nextPoll()

    expect(reads).toHaveLength(1)
  })
})
