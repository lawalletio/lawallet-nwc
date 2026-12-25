import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { RemoteWalletNotificationsPanel } from '@/components/wallet/remote-wallet-notifications-panel'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type {
  RemoteWalletNotificationData,
  RemoteWalletNotificationDeliveryData
} from '@/lib/client/hooks/use-remote-wallet-notifications'

const NOTIFICATIONS = '/api/remote-wallets/w1/notifications'
const DELIVERIES = '/api/remote-wallets/w1/notification-deliveries'
const NOW = '2026-08-04T10:00:00.000Z'

function delivery(
  overrides: Partial<RemoteWalletNotificationDeliveryData> = {}
): RemoteWalletNotificationDeliveryData {
  return {
    id: 'd1',
    notificationId: 'n-hook',
    notification: {
      id: 'n-hook',
      name: 'Accounting',
      channel: 'WEBHOOK',
      enabled: true
    },
    eventKey: 'received:hash-1',
    action: 'RECEIVED',
    payload: { amountMsats: 21000 },
    status: 'SUCCEEDED',
    attemptCount: 1,
    lastError: null,
    nextRetryAt: NOW,
    completedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    attempts: [],
    ...overrides
  }
}

function notification(
  overrides: Partial<RemoteWalletNotificationData> = {}
): RemoteWalletNotificationData {
  return {
    id: 'n-hook',
    name: 'Accounting',
    channel: 'WEBHOOK',
    action: 'RECEIVED',
    enabled: true,
    pausedAt: null,
    webhookUrl: 'https://books.example/hooks/wallet',
    nostrKind: null,
    nostrRecipient: null,
    nostrRelays: [],
    nostrContent: null,
    nip44: false,
    createdAt: NOW,
    updatedAt: NOW,
    deliveries: [],
    ...overrides
  }
}

const NOSTR = notification({
  id: 'n-nostr',
  name: 'Team feed',
  channel: 'NOSTR',
  action: 'FORWARDED',
  enabled: false,
  webhookUrl: null,
  nostrKind: 1,
  nip44: true
})

function serve(
  notifications: RemoteWalletNotificationData[] = [],
  deliveries: RemoteWalletNotificationDeliveryData[] = []
) {
  return {
    lists: respond('get', NOTIFICATIONS, { notifications }),
    journal: respond('get', DELIVERIES, { deliveries, nextCursor: null })
  }
}

function card(name: string) {
  const article = screen
    .getAllByRole('article')
    .find(node => within(node).queryByRole('heading', { name }))
  if (!article) throw new Error(`No channel card named ${name}`)
  return within(article)
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('RemoteWalletNotificationsPanel · channels', () => {
  it('explains that nothing is delivered yet when the wallet has no channels', async () => {
    serve()
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    expect(
      await screen.findByText('No outbound notifications')
    ).toBeInTheDocument()
    expect(screen.getByText('0 channels')).toBeInTheDocument()
    expect(
      await screen.findByText(
        'Delivery activity will appear here after the next matching wallet event.'
      )
    ).toBeInTheDocument()
  })

  it('says the notifications are unavailable when they cannot be loaded', async () => {
    respondError('get', NOTIFICATIONS, 500)
    respond('get', DELIVERIES, { deliveries: [], nextCursor: null })
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    expect(
      await screen.findByText('Notifications are unavailable.')
    ).toBeInTheDocument()
    expect(screen.queryByText('No outbound notifications')).toBeNull()
  })

  it('lists each channel with where it delivers, what triggers it and its last outcome', async () => {
    serve([
      notification({ deliveries: [delivery({ status: 'SUCCEEDED' })] }),
      NOSTR
    ])
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    await screen.findByRole('heading', { name: 'Accounting' })
    expect(screen.getByText('2 channels')).toBeInTheDocument()
    const hook = card('Accounting')
    expect(
      hook.getByText('https://books.example/hooks/wallet')
    ).toBeInTheDocument()
    expect(hook.getByText('On received')).toBeInTheDocument()
    expect(hook.getByText('Live')).toBeInTheDocument()
    expect(hook.getByText('Last: succeeded')).toBeInTheDocument()
    expect(hook.queryByText('NIP-44')).toBeNull()

    const nostr = card('Team feed')
    expect(nostr.getByText('Kind 1')).toBeInTheDocument()
    expect(nostr.getByText('On forwarded')).toBeInTheDocument()
    expect(nostr.getByText('Paused')).toBeInTheDocument()
    expect(nostr.getByText('NIP-44')).toBeInTheDocument()
    expect(nostr.getByText('Waiting for first event')).toBeInTheDocument()
  })

  it('pauses a live channel and reloads the list', async () => {
    const user = userEvent.setup()
    const { lists } = serve([notification()])
    const patches = respond('patch', `${NOTIFICATIONS}/n-hook`, {
      notifications: []
    })
    render(<RemoteWalletNotificationsPanel walletId="w1" />)
    await screen.findByRole('heading', { name: 'Accounting' })
    const loads = lists.length

    await user.click(card('Accounting').getByRole('button', { name: 'Pause' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Notification paused')
    )
    expect(patches).toHaveLength(1)
    expect(patches[0].body).toEqual({ enabled: false })
    await waitFor(() => expect(lists.length).toBeGreaterThan(loads))
  })

  it('resumes a paused channel', async () => {
    const user = userEvent.setup()
    serve([NOSTR])
    const patches = respond('patch', `${NOTIFICATIONS}/n-nostr`, {
      notifications: []
    })
    render(<RemoteWalletNotificationsPanel walletId="w1" />)
    await screen.findByRole('heading', { name: 'Team feed' })

    await user.click(card('Team feed').getByRole('button', { name: 'Resume' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Notification resumed')
    )
    expect(patches[0].body).toEqual({ enabled: true })
  })

  it('reports why a channel could not be paused', async () => {
    const user = userEvent.setup()
    serve([notification()])
    respondError(
      'patch',
      `${NOTIFICATIONS}/n-hook`,
      404,
      'Notification not found',
      'NOT_FOUND'
    )
    render(<RemoteWalletNotificationsPanel walletId="w1" />)
    await screen.findByRole('heading', { name: 'Accounting' })

    await user.click(card('Accounting').getByRole('button', { name: 'Pause' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Notification not found')
    )
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('RemoteWalletNotificationsPanel · delivery journal', () => {
  it.each([
    ['REJECTED', 'WEBHOOK', 'Rejected'],
    ['EXPIRED', 'WEBHOOK', 'Expired'],
    // Nostr events are idempotent by id, so an unconfirmed one can go again.
    ['UNKNOWN', 'NOSTR', 'Unknown']
  ] as const)(
    'offers a retry for a %s %s delivery',
    async (status, channel, label) => {
      serve(
        [notification()],
        [
          delivery({
            status,
            attemptCount: 3,
            lastError: 'no answer',
            notification: { id: 'n', name: 'Channel', channel, enabled: true }
          })
        ]
      )
      render(<RemoteWalletNotificationsPanel walletId="w1" />)

      expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.getByText(/3 attempts · no answer/)).toBeInTheDocument()
    }
  )

  it.each([
    // A webhook that timed out may have been received: resending it could
    // deliver the same event twice, so its outcome waits instead.
    ['UNKNOWN', 'WEBHOOK', 'Unknown'],
    ['PENDING', 'NOSTR', 'Pending'],
    ['READY', 'WEBHOOK', 'Ready'],
    ['SUCCEEDED', 'WEBHOOK', 'Succeeded']
  ] as const)(
    'offers no retry for a %s %s delivery, only its details',
    async (status, channel, label) => {
      serve(
        [],
        [
          delivery({
            status,
            notification: { id: 'n', name: 'Channel', channel, enabled: true }
          })
        ]
      )
      render(<RemoteWalletNotificationsPanel walletId="w1" />)

      expect(
        await screen.findByRole('button', { name: 'Details' })
      ).toBeEnabled()
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.getByText(/1 attempt$/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    }
  )

  it('keeps the history of a channel that was removed since', async () => {
    serve([], [delivery({ notification: null })])
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    expect(await screen.findByText('Removed notification')).toBeInTheDocument()
  })

  it('queues a retry for a rejected delivery and reloads the journal', async () => {
    const user = userEvent.setup()
    const { journal } = serve(
      [notification()],
      [delivery({ id: 'd-bad', status: 'REJECTED', lastError: 'HTTP 500' })]
    )
    const retries = respond('post', `${DELIVERIES}/d-bad/retry`, {
      accepted: true
    })
    render(<RemoteWalletNotificationsPanel walletId="w1" />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    const loads = journal.length

    await user.click(retry)

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Retry queued')
    )
    expect(retries).toHaveLength(1)
    expect(retries[0].body).toEqual({})
    await waitFor(() => expect(journal.length).toBeGreaterThan(loads))
  })

  it('reports a retry the server refused', async () => {
    const user = userEvent.setup()
    serve(
      [notification()],
      [delivery({ id: 'd-bad', status: 'REJECTED', lastError: 'HTTP 500' })]
    )
    respondError(
      'post',
      `${DELIVERIES}/d-bad/retry`,
      409,
      'Delivery is already being retried',
      'CONFLICT'
    )
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Delivery is already being retried'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows the attempts, the error and the payload of one delivery', async () => {
    const user = userEvent.setup()
    const attempt = {
      id: 'a1',
      attemptNo: 1,
      requestId: 'req-1',
      status: 'REJECTED',
      responseStatus: 500,
      responseBody: null,
      nostrEventId: null,
      errorCode: null,
      errorMessage: 'HTTP 500 from endpoint',
      createdAt: NOW,
      resolvedAt: NOW
    }
    serve(
      [notification()],
      [
        delivery({
          status: 'REJECTED',
          attemptCount: 3,
          lastError: 'Endpoint keeps failing',
          attempts: [
            attempt,
            {
              ...attempt,
              id: 'a2',
              attemptNo: 2,
              errorMessage: null,
              nostrEventId: 'nostr-event-2'
            },
            {
              ...attempt,
              id: 'a3',
              attemptNo: 3,
              requestId: 'req-3',
              errorMessage: null
            }
          ]
        })
      ]
    )
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    const dialog = within(
      await screen.findByRole('dialog', { name: /Notification delivery/ })
    )
    expect(dialog.getByText('received:hash-1')).toBeInTheDocument()
    expect(dialog.getByText('On received')).toBeInTheDocument()
    expect(dialog.getByRole('status')).toHaveTextContent(
      'Endpoint keeps failing'
    )
    // Each attempt is identified by the most telling thing known about it.
    expect(dialog.getByText('Attempt 1')).toBeInTheDocument()
    expect(dialog.getByText('HTTP 500 from endpoint')).toBeInTheDocument()
    expect(dialog.getByText('nostr-event-2')).toBeInTheDocument()
    expect(dialog.getByText('req-3')).toBeInTheDocument()
    expect(dialog.getByText(/"amountMsats": 21000/)).toBeInTheDocument()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('says no attempt has started for a delivery that is still queued', async () => {
    const user = userEvent.setup()
    serve(
      [notification()],
      [delivery({ status: 'READY', attemptCount: 0, action: 'FORWARDED' })]
    )
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('No attempt started yet.')).toBeInTheDocument()
    expect(dialog.getByText('On forwarded')).toBeInTheDocument()
    expect(dialog.queryByRole('status')).toBeNull()
  })

  it('walks the journal page by page with the server’s cursor', async () => {
    const user = userEvent.setup()
    respond('get', NOTIFICATIONS, { notifications: [notification()] })
    const journal: string[] = []
    server.use(
      http.get(`*${DELIVERIES}`, ({ request }) => {
        const url = new URL(request.url)
        journal.push(url.search)
        const second = url.searchParams.get('cursor') === 'cursor-2'
        return HttpResponse.json({
          deliveries: [
            delivery({
              id: second ? 'older' : 'newer',
              lastError: second ? 'older delivery' : 'newer delivery'
            })
          ],
          nextCursor: second ? null : 'cursor-2'
        })
      })
    )
    render(<RemoteWalletNotificationsPanel walletId="w1" />)

    expect(await screen.findByText(/newer delivery/)).toBeInTheDocument()
    expect(journal[0]).toBe('?limit=8')
    expect(
      screen.getByRole('button', { name: 'Previous deliveries page' })
    ).toHaveAttribute('aria-disabled', 'true')

    await user.click(
      screen.getByRole('button', { name: 'Next deliveries page' })
    )

    expect(await screen.findByText(/older delivery/)).toBeInTheDocument()
    expect(screen.getByText('Page 2')).toBeInTheDocument()
    expect(journal.at(-1)).toBe('?cursor=cursor-2&limit=8')
    expect(
      screen.getByRole('button', { name: 'Next deliveries page' })
    ).toHaveAttribute('aria-disabled', 'true')

    await user.click(
      screen.getByRole('button', { name: 'Previous deliveries page' })
    )

    expect(await screen.findByText(/newer delivery/)).toBeInTheDocument()
    expect(screen.getByText('Page 1')).toBeInTheDocument()
  })
})

describe('RemoteWalletNotificationsPanel · adding a channel', () => {
  async function openForm(user: ReturnType<typeof userEvent.setup>) {
    render(<RemoteWalletNotificationsPanel walletId="w1" />)
    await screen.findByText('No outbound notifications')
    await user.click(screen.getByRole('button', { name: 'Add notification' }))
    return within(
      await screen.findByRole('dialog', { name: 'Add wallet notification' })
    )
  }

  it('creates a webhook channel and shows it in the list', async () => {
    const user = userEvent.setup()
    let created = false
    respond('get', DELIVERIES, { deliveries: [], nextCursor: null })
    respond('get', NOTIFICATIONS, () => ({
      notifications: created ? [notification()] : []
    }))
    const posts: unknown[] = []
    server.use(
      http.post(`*${NOTIFICATIONS}`, async ({ request }) => {
        posts.push(await request.json())
        created = true
        return HttpResponse.json({ notifications: [notification()] })
      })
    )
    const form = await openForm(user)

    await user.type(
      form.getByPlaceholderText('Accounting webhook'),
      '  Accounting  '
    )
    await user.type(
      form.getByPlaceholderText('https://example.com/hooks/wallet'),
      'https://books.example/hooks/wallet'
    )
    await user.click(form.getByRole('button', { name: 'Create notification' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Notification is live')
    )
    expect(posts).toEqual([
      {
        name: 'Accounting',
        channel: 'WEBHOOK',
        action: 'RECEIVED',
        webhookUrl: 'https://books.example/hooks/wallet'
      }
    ])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(
      await screen.findByRole('heading', { name: 'Accounting' })
    ).toBeInTheDocument()
    expect(screen.getByText('1 channel')).toBeInTheDocument()
  })

  it('creates an encrypted Nostr channel with the kind, recipient, relays and template given', async () => {
    const user = userEvent.setup()
    serve()
    const posts = respond('post', NOTIFICATIONS, { notifications: [] })
    const form = await openForm(user)

    await user.click(form.getByRole('radio', { name: 'Nostr' }))
    await user.type(
      form.getByPlaceholderText('Accounting webhook'),
      'Team feed'
    )
    await user.selectOptions(form.getByRole('combobox'), 'FORWARDED')
    const kind = form.getByRole('spinbutton')
    await user.clear(kind)
    await user.type(kind, '9')
    await user.type(form.getByPlaceholderText('npub1…'), ' npub1recipient ')
    const relays = form.getByDisplayValue(/^wss:\/\/relay\.damus\.io(?:\s|$)/)
    await user.clear(relays)
    await user.type(relays, 'wss://one.example{Enter}{Enter}wss://two.example')
    const content = form.getByDisplayValue('{{payload}}')
    await user.clear(content)
    await user.type(content, 'paid')
    await user.click(form.getByRole('switch', { name: 'Encrypt with NIP-44' }))
    await user.click(form.getByRole('button', { name: 'Create notification' }))

    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0].body).toEqual({
      name: 'Team feed',
      channel: 'NOSTR',
      action: 'FORWARDED',
      kind: 9,
      pTag: 'npub1recipient',
      relays: ['wss://one.example', 'wss://two.example'],
      content: 'paid',
      nip44: true
    })
  })

  it('asks for a name before sending anything', async () => {
    const user = userEvent.setup()
    serve()
    const posts = respond('post', NOTIFICATIONS, { notifications: [] })
    const form = await openForm(user)

    await user.type(form.getByPlaceholderText('Accounting webhook'), '   ')
    await user.click(form.getByRole('button', { name: 'Create notification' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Give this notification a name')
    )
    await settle()
    expect(posts).toHaveLength(0)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('keeps the form open with the server’s reason when the channel is refused', async () => {
    const user = userEvent.setup()
    serve()
    respondError(
      'post',
      NOTIFICATIONS,
      400,
      'Webhook URL must be https',
      'VALIDATION_ERROR'
    )
    const form = await openForm(user)

    await user.type(form.getByPlaceholderText('Accounting webhook'), 'Books')
    await user.type(
      form.getByPlaceholderText('https://example.com/hooks/wallet'),
      'http://books.example/hook'
    )
    await user.click(form.getByRole('button', { name: 'Create notification' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Webhook URL must be https')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('closes without creating anything when cancelled', async () => {
    const user = userEvent.setup()
    serve()
    const posts = respond('post', NOTIFICATIONS, { notifications: [] })
    const form = await openForm(user)

    await user.type(form.getByPlaceholderText('Accounting webhook'), 'Books')
    await user.click(form.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settle()
    expect(posts).toHaveLength(0)
  })
})
