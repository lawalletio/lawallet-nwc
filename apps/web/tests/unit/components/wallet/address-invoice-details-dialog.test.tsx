import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AddressInvoice,
  AddressProxyAttempt,
  AddressProxyPayment
} from '@/lib/client/hooks/use-wallet-addresses'

// Complements address-invoices-card.test.tsx (the ledger and a recovery that
// succeeds): what the dialog says when a blocked forward cannot be recovered.
const mocks = vi.hoisted(() => ({
  retryForwarding: vi.fn(),
  changeDestination: vi.fn(),
  recovering: false,
  recoveryError: null as Error | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/lib/client/hooks/use-wallet-addresses', () => ({
  useProxyForwardingMutations: () => ({
    retryForwarding: mocks.retryForwarding,
    changeDestination: mocks.changeDestination,
    recovering: mocks.recovering,
    recoveryError: mocks.recoveryError
  })
}))

// The address field is the shared suggesting input: it reads the caller's own
// domain through useApi and looks avatars up over the network.
vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({ data: { lightningAddress: 'me@lawallet.io' } })
}))

vi.mock('@/lib/client/hooks/use-lightning-address-avatar', () => ({
  useLightningAddressAvatar: () => ({
    avatarUrl: null,
    name: null,
    loading: false
  })
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { AddressInvoiceDetailsDialog } from '@/components/wallet/address-invoice-details-dialog'

function attempt(attemptNo: number, status: string): AddressProxyAttempt {
  return {
    id: `attempt-${attemptNo}`,
    attemptNo,
    requestId: `request-${attemptNo}`,
    bolt11: `lnbc1destination${attemptNo}`,
    paymentHash: String(attemptNo).repeat(64),
    amountMsats: '9950',
    status,
    routingFeeMsats: null,
    errorCode: null,
    errorMessage: status === 'FAILED' ? 'No route found' : null,
    expiresAt: '2026-02-01T01:00:00.000Z',
    createdAt: `2026-02-01T00:0${attemptNo}:00.000Z`,
    updatedAt: `2026-02-01T00:0${attemptNo}:30.000Z`,
    resolvedAt: null
  }
}

function blockedInvoice(
  proxy: Partial<AddressProxyPayment> = {}
): AddressInvoice {
  return {
    id: 'invoice-1',
    amountSats: 10,
    amountMsats: '10000',
    bolt11: 'lnbc1incoming',
    description: 'Proxy payment to bob@example.com',
    status: 'PAID',
    comment: null,
    paymentHash: 'a'.repeat(64),
    createdAt: '2026-02-01T00:00:00.000Z',
    paidAt: '2026-02-01T00:01:00.000Z',
    expiresAt: '2026-02-01T01:00:00.000Z',
    proxy: {
      id: 'proxy-payment-1',
      status: 'BLOCKED',
      destination: 'bob@example.com',
      feeBps: 50,
      grossAmountMsats: '10000',
      serviceFeeMsats: '50',
      destinationAmountMsats: '9950',
      forwardedAmountMsats: null,
      routingFeeMsats: null,
      sourcePaidAt: '2026-02-01T00:01:00.000Z',
      forwardedAt: null,
      receiptEventId: null,
      receiptPublishedAt: null,
      retryCount: 3,
      nextRetryAt: '2026-02-01T00:10:00.000Z',
      leaseExpiresAt: null,
      lastError: 'Destination did not return an invoice',
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:02:00.000Z',
      attemptCount: 0,
      attempts: [],
      ...proxy
    }
  }
}

const onUpdated = vi.fn()

function renderDialog(invoice: AddressInvoice | null = blockedInvoice()) {
  return render(
    <AddressInvoiceDetailsDialog
      username="proxy"
      invoice={invoice}
      open
      onOpenChange={() => {}}
      onUpdated={onUpdated}
    />
  )
}

const retryButton = () =>
  screen.getByRole('button', { name: 'Retry forwarding' })

async function openDestinationForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Change address' }))
  return screen.getByLabelText('New Lightning address')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.recovering = false
  mocks.recoveryError = null
  onUpdated.mockResolvedValue(undefined)
})

describe('AddressInvoiceDetailsDialog retry', () => {
  it('shows why the payment is still blocked after a retry', async () => {
    mocks.retryForwarding.mockResolvedValue({
      success: true,
      action: 'retry',
      payment: { status: 'BLOCKED', lastError: 'Destination wallet is offline' }
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(retryButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Destination wallet is offline'
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(onUpdated).toHaveBeenCalledTimes(1)
  })

  it('says the payment is still blocked when the retry gives no reason', async () => {
    mocks.retryForwarding.mockResolvedValue({
      success: true,
      action: 'retry',
      payment: { status: 'BLOCKED', lastError: null }
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(retryButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Forwarding is still blocked'
      )
    )
  })

  it('says the retry started when the payment is on its way but not settled', async () => {
    mocks.retryForwarding.mockResolvedValue({
      success: true,
      action: 'retry',
      payment: { status: 'PROCESSING', lastError: null }
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(retryButton())

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith(
        'Forwarding retry started'
      )
    )
  })

  it('shows why the retry request was refused and does not reload the invoice', async () => {
    mocks.retryForwarding.mockRejectedValue(
      new Error('A forward is already in flight')
    )
    const user = userEvent.setup()
    renderDialog()

    await user.click(retryButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'A forward is already in flight'
      )
    )
    expect(onUpdated).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('falls back to a generic message when the retry fails without a reason', async () => {
    mocks.retryForwarding.mockRejectedValue('boom')
    const user = userEvent.setup()
    renderDialog()

    await user.click(retryButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Could not retry forwarding'
      )
    )
  })

  it('locks both recovery actions while one is in flight', async () => {
    mocks.recovering = true
    const user = userEvent.setup()
    renderDialog()

    expect(retryButton()).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Change address' })
    ).toBeDisabled()
    await user.click(retryButton())

    expect(mocks.retryForwarding).not.toHaveBeenCalled()
  })

  it.each([
    ['a blocked payment that reports no error', { lastError: null }],
    [
      'a payment that is retrying on its own',
      { status: 'PENDING', lastError: 'Temporary failure, will retry' }
    ]
  ])('offers no manual recovery for %s', (_case, proxy) => {
    renderDialog(blockedInvoice(proxy))

    expect(
      screen.queryByRole('button', { name: 'Retry forwarding' })
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Change address' })).toBeNull()
  })
})

describe('AddressInvoiceDetailsDialog destination change', () => {
  it('does not save a destination that is the current one in another case', async () => {
    const user = userEvent.setup()
    renderDialog()
    const input = await openDestinationForm(user)

    expect(input).toHaveValue('bob@example.com')
    await user.clear(input)
    await user.type(input, 'BOB@Example.com')

    expect(
      screen.getByRole('button', { name: 'Save destination' })
    ).toBeDisabled()
    expect(mocks.changeDestination).not.toHaveBeenCalled()
  })

  it('shows why the new destination was refused and keeps the form open', async () => {
    mocks.changeDestination.mockRejectedValue(
      new Error('carol@example.org does not accept payments')
    )
    const user = userEvent.setup()
    renderDialog()
    const input = await openDestinationForm(user)

    await user.clear(input)
    await user.type(input, ' carol@example.org ')
    await user.click(screen.getByRole('button', { name: 'Save destination' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'carol@example.org does not accept payments'
      )
    )
    expect(mocks.changeDestination).toHaveBeenCalledExactlyOnceWith(
      'carol@example.org'
    )
    expect(onUpdated).not.toHaveBeenCalled()
    expect(screen.getByLabelText('New Lightning address')).toBeInTheDocument()
  })

  it('falls back to a generic message when the change fails without a reason', async () => {
    mocks.changeDestination.mockRejectedValue('boom')
    const user = userEvent.setup()
    renderDialog()
    const input = await openDestinationForm(user)

    await user.clear(input)
    await user.type(input, 'carol@example.org')
    await user.click(screen.getByRole('button', { name: 'Save destination' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Could not change destination'
      )
    )
  })

  it('closes the form and confirms once the destination is saved', async () => {
    mocks.changeDestination.mockResolvedValue({
      success: true,
      action: 'change_destination',
      payment: { status: 'BLOCKED', lastError: null }
    })
    const user = userEvent.setup()
    renderDialog()
    const input = await openDestinationForm(user)

    await user.clear(input)
    await user.type(input, 'carol@example.org')
    await user.click(screen.getByRole('button', { name: 'Save destination' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith(
        'Destination updated — ready to retry'
      )
    )
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('New Lightning address')).toBeNull()
  })

  it('keeps the last recovery error next to the form', async () => {
    mocks.recoveryError = new Error('Destination must be a Lightning address')
    const user = userEvent.setup()
    renderDialog()

    await openDestinationForm(user)

    expect(
      screen.getByText('Destination must be a Lightning address')
    ).toBeInTheDocument()
  })
})

describe('AddressInvoiceDetailsDialog ledger', () => {
  it('lists every forwarding attempt with its outcome when there was more than one', () => {
    renderDialog(
      blockedInvoice({
        attemptCount: 5,
        attempts: [attempt(2, 'FAILED'), attempt(1, 'FAILED')]
      })
    )

    expect(
      screen.getByRole('heading', { name: 'Attempt history' })
    ).toBeInTheDocument()
    expect(screen.getByText('· Latest 2 of 5')).toBeInTheDocument()
    expect(screen.getByText('Attempt #2')).toBeInTheDocument()
    expect(screen.getByText('Attempt #1')).toBeInTheDocument()
    // The latest attempt is the destination leg, with the reason it failed.
    expect(screen.getByText('Destination invoice · #2')).toBeInTheDocument()
    expect(screen.getByText('No route found')).toBeInTheDocument()
  })

  it('says no destination invoice was recorded when forwarding never got one', () => {
    renderDialog()

    expect(screen.getByText('Not recorded')).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Attempt history' })
    ).toBeNull()
  })

  it('renders nothing without an invoice', () => {
    renderDialog(null)

    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
