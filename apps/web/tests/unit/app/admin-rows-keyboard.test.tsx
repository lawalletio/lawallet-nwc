import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({ api: null as unknown }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=events')
}))
vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))
vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.api,
    loading: false,
    error: null,
    refetch: vi.fn()
  })
}))
vi.mock('@/lib/client/hooks/use-activity', () => ({
  useActivity: () => ({
    data: [
      {
        id: 'log-1',
        createdAt: '2026-01-02T03:04:05.000Z',
        timestamp: '2026-01-02T03:04:05.000Z',
        category: 'CARD',
        level: 'INFO',
        event: 'card.created',
        message: 'New card created',
        reqId: null,
        userId: null,
        metadata: null
      }
    ],
    loading: false,
    error: null,
    hasMore: false,
    loadMore: vi.fn(),
    refetch: vi.fn()
  })
}))

import ActivityPage from '@/app/admin/activity/page'
import ListenerPage from '@/app/admin/listener/page'
import { SwapsTable } from '@/components/admin/swaps/swaps-table'

const createdAt = '2026-01-02T03:04:05.000Z'

beforeEach(() => {
  mocks.api = null
})

describe.each(['{Enter}', ' '])('a clickable row opened with %j', key => {
  it('shows the details of an activity entry, and goes back to its row', async () => {
    render(<ActivityPage />)
    const opener = screen.getByRole('button', { name: 'New card created' })
    opener.focus()
    await userEvent.keyboard(key)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it('opens a swap, once', async () => {
    mocks.api = {
      items: [
        {
          id: 'swap-1',
          provider: 'WAPU',
          destination: 'alice.pesos',
          holderName: 'Alice',
          amountArs: 1000,
          amountSats: 700,
          amountUsdt: null,
          network: 'LIGHTNING',
          status: 'PENDING',
          providerStatus: null,
          payinTx: null,
          expiresAt: null,
          createdAt
        }
      ],
      total: 1,
      page: 1,
      pageSize: 10
    }
    const onOpen = vi.fn()
    render(
      <SwapsTable
        page={1}
        onPageChange={vi.fn()}
        onOpen={onOpen}
        onNew={vi.fn()}
      />
    )
    screen.getByRole('button', { name: 'Alice' }).focus()
    await userEvent.keyboard(key)
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('swap-1')
  })

  it('shows a listener event, but not from the wallet link in its row', async () => {
    mocks.api = {
      state: 'ok',
      status: {
        startedAt: createdAt,
        uptimeSeconds: 1,
        relays: [],
        connections: [],
        counters: { eventsReceived: 1 },
        recentEvents: [
          {
            eventKey: 'event-1',
            walletId: 'wallet-1',
            walletName: 'Main wallet',
            type: 'payment_received',
            paymentHash: null,
            amountMsats: 1000,
            receivedAt: createdAt,
            webhookStatus: 'delivered'
          }
        ]
      }
    }
    render(<ListenerPage />)
    const link = screen.getByRole('link', { name: 'Main wallet' })
    link.addEventListener('click', e => e.preventDefault())
    link.focus()
    await userEvent.keyboard(key)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    screen
      .getByRole('button', { name: 'View details for payment_received event' })
      .focus()
    await userEvent.keyboard(key)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
