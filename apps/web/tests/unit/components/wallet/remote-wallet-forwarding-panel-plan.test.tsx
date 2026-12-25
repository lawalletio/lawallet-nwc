import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'

// Same boundary as remote-wallet-forwarding-panel.test.tsx: the data hooks.
vi.mock('@/lib/client/hooks/use-remote-wallet-forwarding', () => ({
  useRemoteWalletReceiveAction: vi.fn(),
  useRemoteWalletForwardReceipts: vi.fn(),
  useRemoteWalletForwardActivity: vi.fn(),
  useRemoteWalletPayment: vi.fn(),
  useRemoteWalletForwardingMutations: vi.fn()
}))

// The destination field reads the signed-in user's own address.
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { RemoteWalletForwardingPanel } from '@/components/wallet/remote-wallet-forwarding-panel'
import { writeAvatar } from '@/lib/client/cache/avatar-cache'
import { __resetContactsCacheForTests } from '@/lib/client/contacts-store'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  useRemoteWalletForwardingMutations,
  useRemoteWalletForwardActivity,
  useRemoteWalletForwardReceipts,
  useRemoteWalletPayment,
  useRemoteWalletReceiveAction,
  type ForwardActivityData,
  type ForwardAttemptData,
  type ForwardLegData,
  type ForwardReceiptData,
  type RemoteWalletReceiveActionData,
  type RemoteWalletZapData
} from '@/lib/client/hooks/use-remote-wallet-forwarding'

const NOW = '2026-08-04T00:00:00.000Z'

function plan(
  overrides: Partial<RemoteWalletReceiveActionData> = {}
): RemoteWalletReceiveActionData {
  return {
    walletId: 'wallet-1',
    eligible: true,
    reason: null,
    configured: true,
    enabled: true,
    enabledAt: '2026-08-01T12:00:00.000Z',
    pausedAt: null,
    pendingReceipts: 3,
    pendingAmountMsats: 8_000,
    attemptInProgress: false,
    routingReserveBps: 100,
    routingReserveBaseSats: 1,
    revision: {
      number: 1,
      feeBps: 50,
      baseFeeSats: 1,
      destinations: [
        { address: 'alice@example.com', allocationBps: 7_500 },
        { address: 'bob@example.com', allocationBps: 2_500 }
      ]
    },
    ...overrides
  }
}

const NO_PLAN = plan({
  configured: false,
  enabled: false,
  enabledAt: null,
  pendingReceipts: 0,
  pendingAmountMsats: 0,
  revision: null
})

function attempt(
  overrides: Partial<ForwardAttemptData> = {}
): ForwardAttemptData {
  return {
    id: 'attempt-1',
    attemptNo: 1,
    bolt11: 'lnbc1attempt',
    paymentHash: 'attempt-hash',
    amountMsats: 1_500,
    requestId: 'leg-1:1',
    status: 'REJECTED',
    preimage: null,
    routingFeeMsats: null,
    routingReserveMsats: 20,
    errorCode: 'INSUFFICIENT_BALANCE',
    errorMessage: 'Not enough balance to pay',
    expiresAt: NOW,
    createdAt: NOW,
    resolvedAt: NOW,
    ...overrides
  }
}

function leg(overrides: Partial<ForwardLegData> = {}): ForwardLegData {
  return {
    id: 'leg-1',
    position: 0,
    destination: 'alice@example.com',
    allocationBps: 7_500,
    requestedAmountMsats: 1_500,
    forwardedAmountMsats: null,
    routingFeeMsats: null,
    routingReserveMsats: 20,
    unusedRoutingReserveMsats: 0,
    routingFeeOverageMsats: 0,
    destinationShortfallMsats: 0,
    status: 'REJECTED',
    retryCount: 1,
    nextRetryAt: NOW,
    lastError: null,
    createdAt: NOW,
    completedAt: null,
    batchAnchorId: null,
    attempts: [],
    ...overrides
  }
}

function receipt(
  overrides: Partial<ForwardReceiptData> = {}
): ForwardReceiptData {
  return {
    id: 'receipt-1',
    walletId: 'wallet-1',
    eventKey: 'event-1',
    sourcePaymentHash: 'aa'.repeat(32),
    comment: null,
    sourceInvoice: null,
    grossAmountMsats: 2_000,
    retainedFeeMsats: 11,
    targetAmountMsats: 1_989,
    forwardedAmountMsats: 1_500,
    routingFeeMsats: 3,
    routingReserveMsats: 20,
    unusedRoutingReserveMsats: 17,
    routingFeeOverageMsats: 0,
    shortfallMsats: 489,
    configRevision: 3,
    status: 'PARTIAL',
    recovered: false,
    sourceSettledAt: NOW,
    lastError: null,
    nextRetryAt: NOW,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    legs: [],
    ...overrides
  }
}

function activityEntry(
  overrides: Partial<ForwardActivityData> = {}
): ForwardActivityData {
  return {
    id: 'activity-1',
    receiptId: 'receipt-1',
    legId: 'leg-1',
    destination: 'alice@example.com',
    attemptNo: 1,
    amountMsats: 7_000,
    status: 'SUCCEEDED',
    errorMessage: null,
    createdAt: NOW,
    ...overrides
  }
}

function query<T>(data: T, extra: Record<string, unknown> = {}) {
  return {
    data,
    loading: false,
    error: null,
    refetch: vi.fn().mockResolvedValue(undefined),
    ...extra
  }
}

function setup({
  action = plan(),
  receipts = [] as ForwardReceiptData[],
  activity = [] as ForwardActivityData[],
  zap = null as RemoteWalletZapData | null,
  zapLoading = false,
  mutations = {} as Record<string, unknown>
} = {}) {
  const actionQuery = query(action)
  const receiptsQuery = query({ receipts, nextCursor: null })
  const activityQuery = query({ activity, nextCursor: null })
  const calls = {
    configure: vi.fn().mockResolvedValue(action),
    setEnabled: vi.fn().mockResolvedValue(action),
    retryReceipt: vi
      .fn()
      .mockResolvedValue({ accepted: true, retryingLegs: 1 }),
    forceForward: vi
      .fn()
      .mockResolvedValue({ accepted: true, forwardingReceipts: 3 }),
    forcing: false,
    loading: false,
    error: null,
    ...mutations
  }
  vi.mocked(useRemoteWalletReceiveAction).mockReturnValue(actionQuery as never)
  vi.mocked(useRemoteWalletForwardReceipts).mockReturnValue(
    receiptsQuery as never
  )
  vi.mocked(useRemoteWalletForwardActivity).mockReturnValue(
    activityQuery as never
  )
  vi.mocked(useRemoteWalletPayment).mockReturnValue(
    query({ zap }, { loading: zapLoading }) as never
  )
  vi.mocked(useRemoteWalletForwardingMutations).mockReturnValue(calls as never)
  return { actionQuery, receiptsQuery, activityQuery, calls }
}

async function openReceipt(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('tab', { name: 'Payments received' }))
  await user.click(screen.getByText('Payment received'))
  return within(
    await screen.findByRole('dialog', { name: 'Forwarding receipt' })
  )
}

beforeEach(() => {
  window.localStorage.clear()
  __resetContactsCacheForTests()
  clearApiCache()
  resetHarness()
  respond('get', '/api/users/me', { lightningAddress: 'me@lawallet.io' })
  // A cached miss keeps the address field's avatar lookup off the network.
  for (const name of ['alice', 'bob', 'carol', 'dave']) {
    writeAvatar(`${name}@example.com`, { avatarUrl: null, name: null })
  }
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('RemoteWalletForwardingPanel · plan state', () => {
  it('says the settings are unavailable when they cannot be loaded', () => {
    setup()
    vi.mocked(useRemoteWalletReceiveAction).mockReturnValue(
      query(null, { error: new Error('boom') }) as never
    )
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(
      screen.getByText('Forwarding settings are unavailable.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers nothing to press while the plan is still loading', () => {
    setup()
    vi.mocked(useRemoteWalletReceiveAction).mockReturnValue(
      query(null, { loading: true }) as never
    )
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.queryByRole('button')).toBeNull()
    expect(
      screen.queryByText('Forwarding settings are unavailable.')
    ).toBeNull()
  })

  it('invites a wallet without a plan to configure one, with nothing to pause or force', () => {
    setup({ action: NO_PLAN })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByText('Not configured')).toBeInTheDocument()
    expect(screen.getByText('No forwarding plan yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Configure' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Force forward' })).toBeNull()
  })

  it('explains why a wallet cannot forward and blocks configuring it', () => {
    setup({
      action: {
        ...NO_PLAN,
        eligible: false,
        reason: 'This wallet cannot send payments'
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByRole('status')).toHaveTextContent(
      'This wallet cannot send payments'
    )
    expect(screen.getByRole('button', { name: 'Configure' })).toBeDisabled()
  })

  it('shows what is pending, the fees and how each destination shares the rest', () => {
    setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const overview = within(screen.getByRole('tabpanel', { name: 'Overview' }))
    expect(overview.getByText('8 sats')).toBeInTheDocument()
    expect(overview.getByText('3')).toBeInTheDocument()
    expect(overview.getByText('0.50% + 1 sat')).toBeInTheDocument()
    expect(overview.getByText('1.00% + 1 sat')).toBeInTheDocument()
    expect(overview.getByText('alice@example.com')).toBeInTheDocument()
    expect(overview.getByText('75.00%')).toBeInTheDocument()
    expect(overview.getByText('bob@example.com')).toBeInTheDocument()
    expect(overview.getByText('25.00%')).toBeInTheDocument()
  })

  it('shows an admin somebody else’s plan without any control that moves or reroutes funds', async () => {
    const user = userEvent.setup()
    setup({
      receipts: [receipt({ legs: [leg({ status: 'REJECTED' })] })]
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" readOnly />)

    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit plan' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Force forward' })).toBeNull()

    const dialog = await openReceipt(user)
    expect(
      dialog.queryByRole('button', { name: 'Retry failed legs' })
    ).toBeNull()
  })
})

describe('RemoteWalletForwardingPanel · pausing and resuming', () => {
  it('pauses a live plan and reloads everything it shows', async () => {
    const user = userEvent.setup()
    const { calls, actionQuery, receiptsQuery, activityQuery } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByText('Live')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Pause' }))

    expect(calls.setEnabled).toHaveBeenCalledWith(false)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Forwarding paused')
    )
    expect(actionQuery.refetch).toHaveBeenCalledTimes(1)
    expect(receiptsQuery.refetch).toHaveBeenCalledTimes(1)
    expect(activityQuery.refetch).toHaveBeenCalledTimes(1)
  })

  it('resumes a paused plan, and does not force funds out while it is paused', async () => {
    const user = userEvent.setup()
    const { calls } = setup({ action: plan({ enabled: false }) })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByText('Paused')).toBeInTheDocument()
    const force = screen.getByRole('button', { name: 'Force forward' })
    expect(force).toBeDisabled()
    expect(force).toHaveAttribute('title', 'Resume forwarding first')

    await user.click(screen.getByRole('button', { name: 'Resume' }))

    expect(calls.setEnabled).toHaveBeenCalledWith(true)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Forwarding resumed')
    )
    expect(calls.forceForward).not.toHaveBeenCalled()
  })

  it('reports why the plan could not be paused', async () => {
    const user = userEvent.setup()
    const { actionQuery } = setup({
      mutations: {
        setEnabled: vi.fn().mockRejectedValue(new Error('Wallet is archived'))
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    await user.click(screen.getByRole('button', { name: 'Pause' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet is archived')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(actionQuery.refetch).not.toHaveBeenCalled()
  })

  it('disables pause while a change is being saved', () => {
    setup({ mutations: { loading: true } })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
  })
})

describe('RemoteWalletForwardingPanel · forcing a forward', () => {
  it('cannot be forced again while the server reports an attempt in progress', () => {
    const { calls } = setup({ action: plan({ attemptInProgress: true }) })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const button = screen.getByRole('button', { name: 'Forwarding…' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute(
      'title',
      'A forwarding attempt is already in progress'
    )
    expect(screen.queryByRole('button', { name: 'Force forward' })).toBeNull()
    expect(calls.forceForward).not.toHaveBeenCalled()
  })

  it('shows what is being prepared, then cannot be forced a second time', async () => {
    const user = userEvent.setup()
    const { calls } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    await user.click(screen.getByRole('button', { name: 'Force forward' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Forwarding started for 3 pending receipts'
      )
    )
    expect(screen.getByText('Preparing 2 destinations')).toBeInTheDocument()
    expect(screen.getByText('8 sats pending')).toBeInTheDocument()
    const busy = screen.getByRole('button', { name: 'Forwarding…' })
    expect(busy).toBeDisabled()
    await user.click(busy)
    expect(calls.forceForward).toHaveBeenCalledTimes(1)
  })

  it('takes the in-progress row back and re-enables the button when the forward could not start', async () => {
    const user = userEvent.setup()
    const { actionQuery } = setup({
      mutations: {
        forceForward: vi
          .fn()
          .mockRejectedValue(new Error('Forwarding is paused'))
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    await user.click(screen.getByRole('button', { name: 'Force forward' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Forwarding is paused')
    )
    expect(screen.queryByText('Attempt processing')).toBeNull()
    expect(
      screen.getByText('Attempts and retries will appear here in real time.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Force forward' })).toBeEnabled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(actionQuery.refetch).not.toHaveBeenCalled()
  })

  it('replaces the placeholder row with the real attempt once it arrives', async () => {
    const user = userEvent.setup()
    setup()
    const { rerender } = render(
      <RemoteWalletForwardingPanel walletId="wallet-1" />
    )

    await user.click(screen.getByRole('button', { name: 'Force forward' }))
    expect(await screen.findByText('Attempt processing')).toBeInTheDocument()

    vi.mocked(useRemoteWalletForwardActivity).mockReturnValue(
      query({
        activity: [
          activityEntry({
            status: 'PENDING',
            createdAt: new Date().toISOString()
          })
        ],
        nextCursor: null
      }) as never
    )
    rerender(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    await waitFor(() =>
      expect(screen.queryByText('Attempt processing')).toBeNull()
    )
    expect(screen.getByText('Attempt 1')).toBeInTheDocument()
    expect(
      screen.getAllByRole('status', { name: 'Forwarding attempt in progress' })
    ).toHaveLength(1)
  })
})

describe('RemoteWalletForwardingPanel · forwarding attempts', () => {
  it('lists settled and failed attempts with their destination, amount and error', async () => {
    const user = userEvent.setup()
    setup({
      activity: [
        activityEntry({ id: 'ok', attemptNo: 2, amountMsats: 7_000 }),
        activityEntry({
          id: 'bad',
          attemptNo: 1,
          destination: 'bob@example.com',
          status: 'REJECTED',
          errorMessage: 'No route found',
          amountMsats: 3_500
        })
      ]
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    await user.click(screen.getByRole('tab', { name: 'Forwarding' }))

    const list = within(screen.getByRole('tabpanel', { name: 'Forwarding' }))
    expect(list.getByText('Attempt 2')).toBeInTheDocument()
    expect(list.getByText('Succeeded')).toBeInTheDocument()
    expect(list.getByText('7 sats')).toBeInTheDocument()
    expect(list.getByText('Attempt 1')).toBeInTheDocument()
    expect(list.getByText('Rejected')).toBeInTheDocument()
    expect(list.getByText('bob@example.com')).toBeInTheDocument()
    expect(list.getByText('No route found')).toBeInTheDocument()
    expect(list.getByText('3.5 sats')).toBeInTheDocument()
    // Neither is still running.
    expect(list.queryByRole('status')).toBeNull()
  })
})

describe('RemoteWalletForwardingPanel · editing the plan', () => {
  async function openEditor(
    user: ReturnType<typeof userEvent.setup>,
    name: 'Edit plan' | 'Configure'
  ) {
    await user.click(screen.getByRole('button', { name }))
    return within(
      await screen.findByRole('dialog', { name: 'Forward incoming payments' })
    )
  }

  it('saves the current plan unchanged and reloads the panel', async () => {
    const user = userEvent.setup()
    const { calls, actionQuery, receiptsQuery } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Edit plan')

    expect(editor.getByLabelText('Percentage fee')).toHaveValue(0.5)
    expect(editor.getByLabelText('Base fee')).toHaveValue('1')
    expect(editor.getByLabelText('Destination 1')).toHaveValue(
      'alice@example.com'
    )
    expect(editor.getByLabelText('Allocation 2')).toHaveValue(25)
    expect(editor.getByText('100.00%')).toBeInTheDocument()

    await user.click(editor.getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Forwarding plan saved and enabled'
      )
    )
    expect(calls.configure).toHaveBeenCalledWith({
      feeBps: 50,
      baseFeeSats: 1,
      enabled: true,
      destinations: [
        { address: 'alice@example.com', allocationBps: 7_500 },
        { address: 'bob@example.com', allocationBps: 2_500 }
      ]
    })
    expect(actionQuery.refetch).toHaveBeenCalledTimes(1)
    expect(receiptsQuery.refetch).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('creates a first plan split between two addresses once the shares add up to 100%', async () => {
    const user = userEvent.setup()
    const { calls } = setup({ action: NO_PLAN })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Configure')

    const save = editor.getByRole('button', { name: 'Save and enable' })
    // A destination without an address is not a plan.
    expect(save).toBeDisabled()

    await user.click(editor.getByLabelText('Destination 1'))
    await user.paste(' carol@example.com ')
    expect(save).toBeEnabled()

    await user.click(editor.getByRole('button', { name: 'Add destination' }))
    await user.click(editor.getByLabelText('Destination 2'))
    await user.paste('dave@example.com')
    await user.clear(editor.getByLabelText('Allocation 1'))
    await user.type(editor.getByLabelText('Allocation 1'), '60')
    await user.clear(editor.getByLabelText('Allocation 2'))
    await user.type(editor.getByLabelText('Allocation 2'), '30')

    expect(editor.getByText('90.00%')).toBeInTheDocument()
    expect(save).toBeDisabled()

    await user.clear(editor.getByLabelText('Allocation 2'))
    await user.type(editor.getByLabelText('Allocation 2'), '40')
    await user.clear(editor.getByLabelText('Percentage fee'))
    await user.type(editor.getByLabelText('Percentage fee'), '1.25')
    await user.clear(editor.getByLabelText('Base fee'))
    await user.type(editor.getByLabelText('Base fee'), '2')
    expect(editor.getByText('100.00%')).toBeInTheDocument()
    await user.click(save)

    await waitFor(() => expect(calls.configure).toHaveBeenCalledTimes(1))
    expect(calls.configure).toHaveBeenCalledWith({
      feeBps: 125,
      baseFeeSats: 2,
      enabled: true,
      destinations: [
        { address: 'carol@example.com', allocationBps: 6_000 },
        { address: 'dave@example.com', allocationBps: 4_000 }
      ]
    })
  })

  it('refuses the same address twice, whatever its letter case', async () => {
    const user = userEvent.setup()
    const { calls } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Edit plan')

    const second = editor.getByLabelText('Destination 2')
    await user.clear(second)
    await user.click(second)
    await user.paste('ALICE@example.com')

    const save = editor.getByRole('button', { name: 'Save changes' })
    expect(save).toBeDisabled()
    await user.click(save)
    expect(calls.configure).not.toHaveBeenCalled()
  })

  it('removes a destination and keeps the last one from being removed', async () => {
    const user = userEvent.setup()
    const { calls } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Edit plan')

    await user.click(
      editor.getAllByRole('button', { name: 'Remove destination' })[1]
    )

    expect(editor.queryByLabelText('Destination 2')).toBeNull()
    expect(editor.getByText('75.00%')).toBeInTheDocument()
    expect(
      editor.getByRole('button', { name: 'Remove destination' })
    ).toBeDisabled()

    await user.clear(editor.getByLabelText('Allocation 1'))
    await user.type(editor.getByLabelText('Allocation 1'), '100')
    await user.click(editor.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(calls.configure).toHaveBeenCalledTimes(1))
    expect(calls.configure.mock.calls[0][0].destinations).toEqual([
      { address: 'alice@example.com', allocationBps: 10_000 }
    ])
  })

  it('keeps the editor open with the reason when the plan is refused', async () => {
    const user = userEvent.setup()
    const { actionQuery } = setup({
      mutations: {
        configure: vi
          .fn()
          .mockRejectedValue(new Error('alice@example.com does not resolve'))
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Edit plan')

    await user.click(editor.getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'alice@example.com does not resolve'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(actionQuery.refetch).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('keeps what was typed when a later read of the plan fails', async () => {
    const { actionQuery } = setup()
    const user = userEvent.setup()
    const { rerender } = render(
      <RemoteWalletForwardingPanel walletId="wallet-1" />
    )
    const editor = await openEditor(user, 'Edit plan')
    const fee = editor.getByLabelText('Base fee')
    await user.clear(fee)
    await user.type(fee, '77')

    vi.mocked(useRemoteWalletReceiveAction).mockReturnValue({
      ...actionQuery,
      error: new Error('boom')
    } as never)
    rerender(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    expect(screen.getByLabelText('Base fee')).toHaveValue('77')
  })

  it('discards the edit when cancelled', async () => {
    const user = userEvent.setup()
    const { calls } = setup()
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const editor = await openEditor(user, 'Edit plan')

    await user.clear(editor.getByLabelText('Allocation 1'))
    await user.click(editor.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls.configure).not.toHaveBeenCalled()
  })
})

describe('RemoteWalletForwardingPanel · a forwarding receipt', () => {
  it('breaks a receipt down into what came in, what was kept and what went out', async () => {
    const user = userEvent.setup()
    setup({
      receipts: [
        receipt({
          lastError: 'One destination is unreachable',
          comment: 'Pizza money',
          recovered: true,
          sourceInvoice: 'lnbc1source',
          revision: { feeBps: 50, baseFeeSats: 1, destinations: [] }
        })
      ]
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const dialog = await openReceipt(user)

    expect(dialog.getByText('Partial')).toBeInTheDocument()
    expect(dialog.getByText('2 sats')).toBeInTheDocument()
    expect(dialog.getByText('0.011 sats')).toBeInTheDocument()
    expect(dialog.getByText('1.5 sats')).toBeInTheDocument()
    expect(dialog.getByText('0.489 sats')).toBeInTheDocument()
    expect(dialog.getByRole('status')).toHaveTextContent(
      'One destination is unreachable'
    )
    expect(dialog.getByText('“Pizza money”')).toBeInTheDocument()
    expect(dialog.getByText('aa'.repeat(32))).toBeInTheDocument()
    expect(dialog.getByText('event-1')).toBeInTheDocument()
    expect(dialog.getByText('Yes')).toBeInTheDocument()
    expect(dialog.getByText('Applied revision 3')).toBeInTheDocument()
    expect(dialog.getByText('0.50% + 1 sat')).toBeInTheDocument()
    expect(dialog.getByText('lnbc1source')).toBeInTheDocument()
  })

  it('says so when a receipt has no error, snapshot or source invoice', async () => {
    const user = userEvent.setup()
    setup({ receipts: [receipt({ status: 'COMPLETED' })] })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const dialog = await openReceipt(user)

    expect(dialog.queryByRole('status')).toBeNull()
    expect(dialog.getByText('No')).toBeInTheDocument()
    expect(
      dialog.getByText('Configuration snapshot unavailable')
    ).toBeInTheDocument()
    expect(dialog.getByText('Not reported')).toBeInTheDocument()
  })

  it('shows every attempt of every destination, with why it failed', async () => {
    const user = userEvent.setup()
    setup({
      receipts: [
        receipt({
          legs: [
            leg({
              routingFeeOverageMsats: 5,
              attempts: [attempt()]
            }),
            leg({
              id: 'leg-2',
              destination: 'bob@example.com',
              allocationBps: 2_500,
              status: 'SUCCEEDED',
              forwardedAmountMsats: 500,
              routingFeeMsats: 3,
              batchAnchorId: 'batch-1',
              attempts: [
                attempt({
                  id: 'attempt-2',
                  attemptNo: 2,
                  status: 'SUCCEEDED',
                  amountMsats: 500,
                  preimage: 'preimage-2',
                  routingFeeMsats: 3,
                  errorCode: null,
                  errorMessage: null
                })
              ]
            })
          ]
        })
      ]
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const dialog = await openReceipt(user)
    await user.click(dialog.getByRole('tab', { name: 'Destinations' }))

    expect(
      dialog.getByText(
        '75.00% · requested 1.5 sats · forwarded 0 sats · reserved 0.02 sats · routing fee 0 sats · unused 0 sats · destination shortfall 0 sats'
      )
    ).toBeInTheDocument()
    expect(
      dialog.getByText('Attempt 1 · Rejected · 1.5 sats')
    ).toBeInTheDocument()
    expect(dialog.getByText('INSUFFICIENT_BALANCE')).toBeInTheDocument()
    expect(dialog.getByText('Not enough balance to pay')).toBeInTheDocument()
    expect(dialog.getByText('Not available')).toBeInTheDocument()
    expect(dialog.getByText('Routing fee over reserve')).toBeInTheDocument()
    expect(dialog.getByText('0.005 sats')).toBeInTheDocument()

    expect(
      dialog.getByText('Batch attempt 2 · Succeeded · 0.5 sats')
    ).toBeInTheDocument()
    expect(dialog.getByText('preimage-2')).toBeInTheDocument()
  })

  it.each(['READY', 'REJECTED', 'EXPIRED'])(
    'retries a receipt with a %s leg and reloads the lists',
    async status => {
      const user = userEvent.setup()
      const { calls, receiptsQuery, activityQuery } = setup({
        receipts: [receipt({ legs: [leg({ status })] })]
      })
      render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

      const dialog = await openReceipt(user)
      await user.click(
        dialog.getByRole('button', { name: 'Retry failed legs' })
      )

      expect(calls.retryReceipt).toHaveBeenCalledWith('receipt-1')
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Forwarding retry queued')
      )
      expect(receiptsQuery.refetch).toHaveBeenCalledTimes(1)
      expect(activityQuery.refetch).toHaveBeenCalledTimes(1)
    }
  )

  // The money rule: a payment is sent again only once the earlier attempt is
  // known to have failed. Unknown and still-running legs wait.
  it.each(['UNKNOWN', 'PENDING', 'SUCCEEDED'])(
    'does not offer to pay a %s leg again',
    async status => {
      const user = userEvent.setup()
      const { calls } = setup({
        receipts: [receipt({ legs: [leg({ status })] })]
      })
      render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

      const dialog = await openReceipt(user)

      expect(
        dialog.queryByRole('button', { name: 'Retry failed legs' })
      ).toBeNull()
      expect(calls.retryReceipt).not.toHaveBeenCalled()
    }
  )

  it('reports a retry that could not be queued', async () => {
    const user = userEvent.setup()
    const { receiptsQuery } = setup({
      receipts: [receipt({ legs: [leg()] })],
      mutations: {
        retryReceipt: vi
          .fn()
          .mockRejectedValue(new Error('Forwarding is paused'))
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const dialog = await openReceipt(user)
    await user.click(dialog.getByRole('button', { name: 'Retry failed legs' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Forwarding is paused')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(receiptsQuery.refetch).not.toHaveBeenCalled()
  })

  it('disables the retry while one is already being queued', async () => {
    const user = userEvent.setup()
    const { calls } = setup({
      receipts: [receipt({ legs: [leg()] })],
      mutations: { loading: true }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)

    const dialog = await openReceipt(user)
    const retry = dialog.getByRole('button', { name: 'Retry failed legs' })

    expect(retry).toBeDisabled()
    await user.click(retry)
    expect(calls.retryReceipt).not.toHaveBeenCalled()
  })
})

describe('RemoteWalletForwardingPanel · zap audit of a receipt', () => {
  const PENDING_ZAP: RemoteWalletZapData = {
    request: { kind: 9734 },
    requestJson: JSON.stringify({ kind: 9734 }),
    receipt: null,
    receiptJson: null,
    receiptEventId: null,
    receiptPublishedAt: null,
    error: null,
    nextRetryAt: null
  }

  it('says a payment that was not a zap has no request and no receipt', async () => {
    const user = userEvent.setup()
    setup({ receipts: [receipt()] })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const dialog = await openReceipt(user)

    await user.click(dialog.getByRole('tab', { name: 'Zap request' }))
    expect(
      dialog.getByText('No zap request was attached to this payment.')
    ).toBeInTheDocument()

    await user.click(dialog.getByRole('tab', { name: 'Zap receipt' }))
    expect(
      dialog.getByText('This payment did not include a zap request.')
    ).toBeInTheDocument()
  })

  it('says the zap audit is loading instead of claiming there is none', async () => {
    const user = userEvent.setup()
    setup({ receipts: [receipt()], zapLoading: true })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const dialog = await openReceipt(user)

    await user.click(dialog.getByRole('tab', { name: 'Zap request' }))
    expect(dialog.getByText('Loading zap audit…')).toBeInTheDocument()

    await user.click(dialog.getByRole('tab', { name: 'Zap receipt' }))
    expect(dialog.getByText('Loading zap receipt…')).toBeInTheDocument()
    expect(
      dialog.queryByText('This payment did not include a zap request.')
    ).toBeNull()
  })

  it('shows a zap receipt that is not published yet as pending', async () => {
    const user = userEvent.setup()
    setup({ receipts: [receipt()], zap: PENDING_ZAP })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const dialog = await openReceipt(user)

    await user.click(dialog.getByRole('tab', { name: 'Zap receipt' }))

    const notice = dialog.getByRole('status')
    expect(notice).toHaveTextContent('Zap receipt pending')
    expect(notice).toHaveTextContent('Awaiting listener-confirmed settlement.')
    expect(notice).not.toHaveTextContent('Next retry')
  })

  it('shows why a zap receipt is late and when it will be tried again', async () => {
    const user = userEvent.setup()
    setup({
      receipts: [receipt()],
      zap: {
        ...PENDING_ZAP,
        error: 'No relay accepted the receipt',
        nextRetryAt: '2026-08-04T00:05:00.000Z'
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const dialog = await openReceipt(user)

    await user.click(dialog.getByRole('tab', { name: 'Zap receipt' }))

    const notice = dialog.getByRole('status')
    expect(notice).toHaveTextContent('No relay accepted the receipt')
    expect(notice).toHaveTextContent(/Next retry /)
  })

  it('says a signed receipt was not published when it has no event id yet', async () => {
    const user = userEvent.setup()
    setup({
      receipts: [receipt()],
      zap: {
        ...PENDING_ZAP,
        receipt: { kind: 9735 },
        receiptJson: JSON.stringify({ kind: 9735 })
      }
    })
    render(<RemoteWalletForwardingPanel walletId="wallet-1" />)
    const dialog = await openReceipt(user)

    await user.click(dialog.getByRole('tab', { name: 'Zap receipt' }))

    expect(dialog.getAllByText('Not published')).toHaveLength(2)
    expect(dialog.getByText('Kind 9735 event')).toBeInTheDocument()
  })
})

describe('RemoteWalletForwardingPanel · payments that were not forwarded', () => {
  const settledAt = Date.parse('2026-07-01T12:00:00.000Z')
  const transaction = {
    type: 'incoming' as const,
    amountSats: 150,
    feesPaidSats: 0,
    description: 'Old payment',
    paymentHash: 'old-hash',
    preimage: null,
    settledAt,
    createdAt: settledAt
  }

  it('opens the details of a regular payment kept in the wallet', async () => {
    const user = userEvent.setup()
    setup()
    render(
      <RemoteWalletForwardingPanel
        walletId="wallet-1"
        transactions={[transaction]}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Payments received' }))
    expect(screen.getByText('+150 sats')).toBeInTheDocument()
    await user.click(screen.getByText('Old payment'))

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('Received')).toBeInTheDocument()
    expect(dialog.getByText('+150')).toBeInTheDocument()
    expect(dialog.getByText('Settled')).toBeInTheDocument()
    expect(useRemoteWalletPayment).toHaveBeenLastCalledWith(
      'wallet-1',
      'old-hash'
    )

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('tags a payment the wallet has not settled yet as pending', async () => {
    const user = userEvent.setup()
    setup({ action: NO_PLAN })
    render(
      <RemoteWalletForwardingPanel
        walletId="wallet-1"
        transactions={[{ ...transaction, settledAt: null }]}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Payments received' }))

    expect(screen.getByText(/· pending$/)).toBeInTheDocument()
  })

  it('warns that the live history is missing while still listing known receipts', async () => {
    const user = userEvent.setup()
    setup({ receipts: [receipt({ legs: [leg(), leg({ id: 'leg-2' })] })] })
    render(
      <RemoteWalletForwardingPanel
        walletId="wallet-1"
        transactionsError={new Error('NWC relay unreachable')}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Payments received' }))

    expect(screen.getByRole('status', { name: '' })).toHaveTextContent(
      'The live wallet history is unavailable; showing known forwarding receipts.'
    )
    expect(screen.getByText(/· 2 destinations$/)).toBeInTheDocument()
    expect(screen.getByText('sent 1.5 sats')).toBeInTheDocument()
  })
})
