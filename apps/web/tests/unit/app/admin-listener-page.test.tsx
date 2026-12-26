import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, type SeenRequest } from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'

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

import ListenerPage from '@/app/admin/listener/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const STATUS = '/api/admin/listener/status'
const OFFLINE = 'Data unavailable while the listener is offline.'

const ago = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString()

function connection(overrides: Record<string, unknown> = {}) {
  return {
    walletId: 'wallet-treasury',
    walletName: 'Treasury',
    userId: 'u-1',
    state: 'ready',
    connected: true,
    relayUrls: ['wss://relay.one/v1'],
    lastEventAt: ago(120),
    lastErrorAt: null,
    lastError: null,
    lastCatchupAt: null,
    ...overrides
  }
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    eventKey: 'event-1',
    walletId: 'wallet-treasury',
    walletName: 'Treasury',
    type: 'payment_received',
    paymentHash: 'cd'.repeat(32),
    amountMsats: 21_000_500,
    receivedAt: ago(30),
    webhookStatus: 'delivered',
    ...overrides
  }
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    version: '2.5.1',
    startedAt: ago(7500),
    uptimeSeconds: 7500,
    relays: [
      { url: 'wss://relay.one/v1', connected: true, walletCount: 1 },
      { url: 'wss://relay.down', connected: false, walletCount: 9 },
      { url: 'wss://relay.busy', connected: true, walletCount: 4 }
    ],
    connections: [
      connection(),
      connection({
        walletId: 'wallet-shop',
        walletName: null,
        state: 'error',
        connected: false,
        relayUrls: ['wss://relay.down', 'not a url'],
        lastEventAt: null,
        lastErrorAt: ago(10),
        lastError: 'relay closed the socket'
      })
    ],
    counters: {
      eventsReceived: 42,
      eventsDuplicate: 0,
      webhooksDelivered: 12,
      webhooksFailed: 0,
      nwcRequests: 0,
      nwcRequestErrors: 0
    },
    recentEvents: [event()],
    ...overrides
  }
}

const ok = (overrides: Record<string, unknown> = {}) => ({
  state: 'ok',
  status: status(overrides)
})

const stat = (name: string) => within(screen.getByRole('group', { name }))
const banner = () => screen.getByRole('heading', { level: 2 })
const firstCells = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map(row => within(row).getAllByRole('cell')[0].textContent)

async function show(
  reply: Parameters<typeof respond>[2],
  tab?: 'connections' | 'events' | 'relays'
) {
  if (tab) nav.search = `tab=${tab}`
  const seen = respond('get', STATUS, reply)
  render(<ListenerPage />)
  await waitFor(() => expect(banner()).not.toHaveTextContent('checking'))
  return seen
}

/** Runs the page's 6-second poll and waits for its answer. */
async function nextPoll(seen: SeenRequest[]) {
  const before = seen.length
  act(() => {
    vi.advanceTimersByTime(6000)
  })
  // `waitFor` polls on an interval of its own.
  vi.useRealTimers()
  await waitFor(() => expect(seen.length).toBeGreaterThan(before))
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.pathname = '/admin/listener'
})

afterEach(() => {
  vi.useRealTimers()
})

describe('/admin/listener', () => {
  describe('the connection banner', () => {
    it('says it is checking, with no figures, until the first status arrives', async () => {
      server.use(http.get(`*${STATUS}`, () => new Promise(() => {})))
      render(<ListenerPage />)

      expect(banner()).toHaveTextContent('Listener checking…')
      expect(screen.getByText('Checking the listener…')).toBeInTheDocument()
      expect(
        screen.getByRole('group', { name: 'Active connections' })
      ).toHaveAttribute('aria-busy', 'true')
      expect(screen.queryByText('Live')).toBeNull()
      expect(screen.queryByText(OFFLINE)).toBeNull()
    })

    it('reports a live listener with its uptime, version and delivery counters', async () => {
      await show(
        ok({
          counters: {
            eventsReceived: 42,
            eventsDuplicate: 0,
            webhooksDelivered: 12,
            webhooksFailed: 2,
            nwcRequests: 0,
            nwcRequestErrors: 0,
            eventsRecovered: 3
          }
        })
      )

      expect(banner()).toHaveTextContent('Listener connected')
      expect(screen.getByText('Live')).toBeInTheDocument()
      expect(screen.getByText('v2.5.1')).toBeInTheDocument()
      expect(
        screen.getByText(
          'Up 2h 5m · 12 webhooks delivered · 2 failed · 3 recovered'
        )
      ).toBeInTheDocument()
      expect(stat('Active connections').getByText('1')).toBeInTheDocument()
      expect(stat('Relays').getByText('3')).toBeInTheDocument()
      expect(stat('Events processed').getByText('42')).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Relay connections 2' })
      ).toBeInTheDocument()
    })

    it.each([
      // The seconds figure ticks: allow for a slow run.
      [42, /^Up 4\ds · 12 webhooks delivered$/],
      [720, /^Up 12m · 12 webhooks delivered$/],
      [90_000, /^Up 1d 1h · 12 webhooks delivered$/]
    ])(
      'derives the uptime from the start time (%i s)',
      async (seconds, text) => {
        await show(ok({ startedAt: ago(seconds), uptimeSeconds: 0 }))

        expect(screen.getByText(text)).toBeInTheDocument()
      }
    )

    it('explains how to enable a listener that is not configured, and shows no data as live', async () => {
      await show({ state: 'disabled' })

      expect(banner()).toHaveTextContent('Listener not configured')
      expect(
        screen.getByRole('link', { name: 'Settings → NWC services' })
      ).toHaveAttribute('href', '/admin/settings?tab=nwc-services')
      expect(screen.queryByText('Live')).toBeNull()
      expect(screen.getByText(OFFLINE)).toBeInTheDocument()
      expect(stat('Relays').getByText('—')).toBeInTheDocument()
    })

    it('reports a listener that never answered as unreachable, with the reason and no data', async () => {
      await show({ state: 'unreachable', error: 'connect ECONNREFUSED' })

      expect(banner()).toHaveTextContent('Listener unreachable')
      expect(
        screen.getByText(
          'The service is configured but not answering: connect ECONNREFUSED'
        )
      ).toBeInTheDocument()
      expect(screen.getByText('Disconnected')).toBeInTheDocument()
      expect(screen.queryByText('Live')).toBeNull()
      expect(screen.getByText(OFFLINE)).toBeInTheDocument()
      expect(screen.queryByRole('table')).toBeNull()
    })

    it('says so without a reason when the proxy gives none', async () => {
      await show({ state: 'unreachable', error: '' })

      expect(
        screen.getByText('The service is configured but not answering.')
      ).toBeInTheDocument()
    })
  })

  describe('when the listener stops answering after a good status', () => {
    it('keeps the last-known rows but labels them disconnected, never live', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const seen = await show(calls =>
        calls.length > 1 ? { state: 'unreachable', error: 'timeout' } : ok()
      )
      expect(screen.getByText('Live')).toBeInTheDocument()

      await nextPoll(seen)

      await waitFor(() =>
        expect(banner()).toHaveTextContent('Listener reconnecting…')
      )
      expect(screen.queryByText('Live')).toBeNull()
      expect(
        screen.getByText(/showing the last-known state and retrying/)
      ).toBeInTheDocument()
      expect(screen.getByText('Treasury')).toBeInTheDocument()
      expect(screen.queryByText(OFFLINE)).toBeNull()
    })

    it('keeps the last good events when only the events feed degrades, and says the feed is degraded', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const seen = await show(
        calls =>
          calls.length > 1
            ? ok({ recentEvents: [], degraded: ['recentEvents'] })
            : ok(),
        'events'
      )
      expect(screen.getByText('payment_received')).toBeInTheDocument()

      await nextPoll(seen)

      await waitFor(() =>
        expect(banner()).toHaveTextContent('Listener connected · feed degraded')
      )
      expect(
        screen.getByText(/part of its status feed is momentarily unavailable/)
      ).toBeInTheDocument()
      expect(screen.getByText('payment_received')).toBeInTheDocument()
    })

    it('recovers to live on the next good poll', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const seen = await show(calls =>
        calls.length > 1 ? ok() : { state: 'unreachable', error: 'timeout' }
      )
      expect(banner()).toHaveTextContent('Listener unreachable')

      await nextPoll(seen)

      await waitFor(() =>
        expect(banner()).toHaveTextContent('Listener connected')
      )
      expect(screen.getByText('Treasury')).toBeInTheDocument()
    })
  })

  describe('tabs', () => {
    it('opens on NWC connections and keeps the chosen tab in the URL', async () => {
      const user = userEvent.setup()
      await show(ok())

      expect(
        screen.getByRole('button', { name: 'NWC connections' })
      ).toHaveAttribute('aria-current', 'true')

      await user.click(screen.getByRole('button', { name: 'Realtime events' }))
      await user.click(
        screen.getByRole('button', { name: /Relay connections/ })
      )
      await user.click(screen.getByRole('button', { name: 'NWC connections' }))

      expect(nav.router.push.mock.calls.map(([url]) => url)).toEqual([
        '/admin/listener?tab=events',
        '/admin/listener?tab=relays',
        '/admin/listener?tab=connections'
      ])
    })
  })

  describe('NWC connections', () => {
    it('lists wallets by most recent activity with their relay, state and last error', async () => {
      await show(ok())

      expect(firstCells()).toEqual([
        'Unnamed walletwallet-shop',
        'Treasurywallet-treasury'
      ])
      const broken = within(screen.getAllByRole('row')[1])
      expect(broken.getByText('relay.down, not a url')).toBeInTheDocument()
      expect(broken.getByText('Error')).toBeInTheDocument()
      expect(broken.getByText(/· relay closed the socket$/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Treasury/ })).toHaveAttribute(
        'href',
        '/admin/remote-wallets/wallet-treasury'
      )
      expect(
        within(screen.getAllByRole('row')[2]).getByText('Ready')
      ).toBeInTheDocument()
    })

    it('says none are tracked yet when the listener has no wallets', async () => {
      await show(ok({ connections: [] }))

      expect(
        screen.getByText(/No active NWC remote wallets to track yet/)
      ).toBeInTheDocument()
      expect(stat('Active connections').getByText('0')).toBeInTheDocument()
    })

    it('pages the wallets twenty at a time', async () => {
      const connections = Array.from({ length: 25 }, (_, i) =>
        connection({
          walletId: `w-${i}`,
          walletName: `Wallet ${i}`,
          lastEventAt: ago(i + 1)
        })
      )
      const user = userEvent.setup()
      await show(ok({ connections }))

      expect(screen.getByText('Wallet 19')).toBeInTheDocument()
      expect(screen.queryByText('Wallet 20')).toBeNull()

      await user.click(screen.getByRole('button', { name: /Next/ }))

      expect(screen.getByText('Wallet 24')).toBeInTheDocument()
      expect(screen.queryByText('Wallet 0')).toBeNull()
    })
  })

  describe('realtime events', () => {
    const FAILED = event({
      eventKey: 'event-failed',
      walletId: 'wallet-gone-0123456789abcdef0123456789',
      walletName: null,
      type: 'payment_sent',
      amountMsats: 5_000_000,
      feesPaidMsats: 2_000,
      preimage: 'ef'.repeat(32),
      invoice: 'lnbc50u1invoice',
      settledAt: 1_790_000_000,
      receivedAt: '2026-10-01T10:00:00.000Z',
      webhookStatus: 'failed',
      webhookAttempts: 2,
      webhookLastError: 'HTTP 502 from web',
      webhookNextAttemptAt: '2026-10-01T10:05:00.000Z',
      recovered: true
    })

    it('lists events newest first with amount and delivery state', async () => {
      await show(
        ok({
          recentEvents: [
            FAILED,
            event(),
            event({
              eventKey: 'event-pending',
              type: 'hold_invoice',
              amountMsats: null,
              receivedAt: ago(5),
              webhookStatus: 'pending'
            })
          ]
        }),
        'events'
      )

      // Each event row holds the button that opens it.
      const rows = screen
        .getAllByRole('button', { name: /^View details/ })
        .map(button => button.closest('tr')!)
      expect(
        rows.map(row => within(row).getAllByRole('cell')[0].textContent)
      ).toEqual(['hold_invoice', 'payment_received', 'payment_sentRecovered'])
      expect(within(rows[0]).getByText('—')).toBeInTheDocument()
      expect(within(rows[0]).getByText('Pending')).toBeInTheDocument()
      expect(within(rows[1]).getByText('21000 sats')).toBeInTheDocument()
      expect(within(rows[1]).getByText('Delivered')).toBeInTheDocument()
      expect(within(rows[2]).getByText('Failed')).toBeInTheDocument()
    })

    it('says no events were recorded yet for a quiet listener', async () => {
      await show(ok({ recentEvents: [] }), 'events')

      expect(screen.getByText(/No NWC events recorded yet/)).toBeInTheDocument()
    })

    it('opens the full record of a failed delivery: amounts, proof, attempts and next retry', async () => {
      const user = userEvent.setup()
      await show(ok({ recentEvents: [FAILED] }), 'events')

      await user.click(
        screen.getByRole('button', {
          name: 'View details for payment_sent event'
        })
      )

      const dialog = within(await screen.findByRole('dialog'))
      expect(dialog.getByText('Recovered')).toBeInTheDocument()
      expect(
        dialog.getByText('5,000 sats (5,000,000 msats)')
      ).toBeInTheDocument()
      expect(dialog.getByText('2 sats (2,000 msats)')).toBeInTheDocument()
      expect(dialog.getByText('cd'.repeat(32))).toBeInTheDocument()
      expect(dialog.getByText('ef'.repeat(32))).toBeInTheDocument()
      expect(dialog.getByText('lnbc50u1invoice')).toBeInTheDocument()
      expect(dialog.getByText('event-failed')).toBeInTheDocument()
      expect(dialog.getByText('2026-10-01 10:00:00 UTC')).toBeInTheDocument()
      expect(dialog.getByText('2026-09-21 14:13:20 UTC')).toBeInTheDocument()
      expect(dialog.getByText('2 attempts')).toBeInTheDocument()
      expect(dialog.getByText('HTTP 502 from web')).toBeInTheDocument()
      expect(
        dialog.getByText(/\(2026-10-01 10:05:00 UTC\)/)
      ).toBeInTheDocument()
      expect(dialog.getByRole('link', { name: /wallet-g/ })).toHaveAttribute(
        'href',
        '/admin/remote-wallets/wallet-gone-0123456789abcdef0123456789'
      )
    })

    it('opens a delivered event from the keyboard without the failure-only rows', async () => {
      const user = userEvent.setup()
      await show(
        ok({
          recentEvents: [
            event({
              paymentHash: null,
              amountMsats: null,
              webhookAttempts: 1,
              receivedAt: 'not-a-date'
            })
          ]
        }),
        'events'
      )

      screen
        .getByRole('button', {
          name: 'View details for payment_received event'
        })
        .focus()
      await user.keyboard('{Enter}')

      const dialog = within(await screen.findByRole('dialog'))
      expect(dialog.getByText('1 attempt')).toBeInTheDocument()
      expect(dialog.getByText('not-a-date')).toBeInTheDocument()
      for (const label of [
        'Fees',
        'Preimage',
        'Invoice',
        'Settled',
        'Last error',
        'Next retry'
      ]) {
        expect(dialog.queryByText(label)).toBeNull()
      }
    })

    it('follows the wallet link without opening the event', async () => {
      const user = userEvent.setup()
      await show(ok(), 'events')

      await user.click(screen.getByRole('link', { name: 'Treasury' }))

      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  describe('relay connections', () => {
    it('lists connected relays first, busiest first, and marks the one that is down', async () => {
      await show(ok(), 'relays')

      expect(firstCells()).toEqual([
        'wss://relay.busy',
        'wss://relay.one/v1',
        'wss://relay.down'
      ])
      expect(
        within(screen.getAllByRole('row')[3]).getByText('Disconnected')
      ).toBeInTheDocument()
      expect(screen.getAllByText('Connected')).toHaveLength(2)
    })

    it('says no relay is held open yet when there are none', async () => {
      await show(ok({ relays: [] }), 'relays')

      expect(screen.getByText(/No relay connections yet/)).toBeInTheDocument()
    })

    it('shows no relay as current while the listener is offline', async () => {
      await show({ state: 'unreachable', error: 'timeout' }, 'relays')

      expect(screen.getByText(OFFLINE)).toBeInTheDocument()
      expect(screen.queryByRole('table')).toBeNull()
    })
  })
})
