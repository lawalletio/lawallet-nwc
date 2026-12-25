import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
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
const listTransactions = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/nwc', async original => ({
  ...(await original<object>()),
  listTransactions
}))

// The panels have their own tests: here, whether they are there and for whom.
vi.mock('@/components/admin/remote-wallet-row-actions', () => ({
  RemoteWalletRowActions: () => <p>Wallet menu</p>
}))
vi.mock('@/components/admin/connection-map/wallet-detail-dialog', () => ({
  WalletActions: ({
    disabled,
    onPaid,
    onReceivingChange
  }: {
    disabled: boolean
    onPaid: () => void
    onReceivingChange: (receiving: boolean) => void
  }) => (
    <div>
      <button disabled={disabled}>Send</button>
      <button onClick={onPaid}>Paid</button>
      <button onClick={() => onReceivingChange(true)}>Receiving</button>
    </div>
  )
}))
vi.mock('@/components/admin/remote-wallet/lncurl-countdown', () => ({
  LncurlCountdown: () => <p>Countdown</p>
}))
vi.mock('@/components/admin/remote-wallet/balance-chart', () => ({
  WalletBalanceChart: () => null
}))
vi.mock('@/components/wallet/remote-wallet-forwarding-panel', () => ({
  RemoteWalletForwardingPanel: ({ readOnly }: { readOnly: boolean }) => (
    <p>{readOnly ? 'Forwarding, to look at' : 'Forwarding'}</p>
  )
}))
vi.mock('@/components/wallet/remote-wallet-receive-protocols', () => ({
  RemoteWalletReceiveProtocols: () => null
}))
vi.mock('@/components/wallet/remote-wallet-notifications-panel', () => ({
  RemoteWalletNotificationsPanel: () => <p>Notifications</p>
}))

import RemoteWalletDetailPage from '@/app/admin/remote-wallets/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const WALLET = '/api/remote-wallets/w1'
const OWNER = 'b'.repeat(64)

const serve = (overrides: object = {}) =>
  respond('get', WALLET, {
    id: 'w1',
    name: 'Savings',
    type: 'NWC',
    status: 'ACTIVE',
    provider: null,
    isDefault: false,
    isOwner: true,
    ...overrides
  })
/** The two reads that only the owner of the wallet may make. */
function privateReads() {
  return {
    balance: respond('get', `${WALLET}/balance`, {
      balanceSats: 1500,
      reachable: true
    }),
    connection: respond('get', `${WALLET}/connection-string`, {
      connectionString: 'nostr+walletconnect://secret'
    })
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listTransactions.mockResolvedValue([])
  clearApiCache()
  resetPage()
  nav.params = { id: 'w1' }
})

describe('/admin/remote-wallets/[id]', () => {
  it('shows the owner the balance, and reads it again after a payment', async () => {
    serve({ isDefault: true })
    const { balance } = privateReads()
    const user = userEvent.setup()
    render(<RemoteWalletDetailPage />)

    expect(await screen.findByText('1,500')).toBeVisible()
    expect(screen.getByLabelText('Balance connected')).toBeVisible()
    expect(screen.getByText('Primary')).toBeVisible()
    expect(screen.getByText('Wallet menu')).toBeVisible()
    await waitFor(() => expect(listTransactions).toHaveBeenCalledOnce())

    const before = balance.length
    await user.click(screen.getByRole('button', { name: 'Paid' }))
    await waitFor(() => expect(balance.length).toBe(before + 1))
    await waitFor(() => expect(listTransactions).toHaveBeenCalledTimes(2))

    await user.click(screen.getByRole('button', { name: 'Receiving' }))
    expect(screen.getByText('Incoming payment…')).toBeVisible()
  })

  it('never asks for the balance or the connection of somebody else', async () => {
    serve({ isOwner: false, ownerPubkey: OWNER })
    const { balance, connection } = privateReads()
    render(<RemoteWalletDetailPage />)

    expect(
      await screen.findByText(/Viewing another user’s wallet/)
    ).toBeVisible()
    expect(screen.getByRole('link', { name: /^npub/ })).toHaveAttribute(
      'href',
      `/admin/users/${OWNER}`
    )
    expect(screen.getByText('Forwarding, to look at')).toBeVisible()
    for (const own of ['Wallet menu', 'Balance', 'Notifications'])
      expect(screen.queryByText(own)).toBeNull()
    await settle()
    expect(balance).toHaveLength(0)
    expect(connection).toHaveLength(0)
    expect(listTransactions).not.toHaveBeenCalled()
  })

  it.each([
    ['DISABLED', 'Disabled'],
    ['REVOKED', 'Revoked'],
    ['DEAD', 'Dead']
  ])('does not contact a wallet that is %s', async (status, label) => {
    serve({ status })
    const { balance, connection } = privateReads()
    render(<RemoteWalletDetailPage />)

    expect((await screen.findAllByText(label))[0]).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent(
      `This wallet is ${status.toLowerCase()}`
    )
    expect(screen.getByLabelText('Balance disabled')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await settle()
    expect(balance).toHaveLength(0)
    expect(connection).toHaveLength(0)
  })

  it('does not read a wallet that did not answer as an empty one', async () => {
    serve()
    privateReads()
    respond('get', `${WALLET}/balance`, { balanceSats: 0, reachable: false })
    render(<RemoteWalletDetailPage />)

    expect(await screen.findByLabelText('Balance error')).toBeVisible()
    expect(screen.getByText('—')).toBeVisible()
    expect(screen.queryByText('0')).toBeNull()
  })

  it('tells how long a wallet of LNCurl lasts, and where it comes from', async () => {
    serve({ provider: 'lncurl', lncurlServerUrl: 'https://lncurl.test' })
    privateReads()
    render(<RemoteWalletDetailPage />)

    expect(await screen.findByText('Countdown')).toBeVisible()
    expect(screen.getByRole('link', { name: /LNCurl/ })).toHaveAttribute(
      'href',
      'https://lncurl.test'
    )
  })

  it.each([
    [
      'cannot be read',
      () => respondError('get', WALLET, 500, 'Down'),
      /Couldn/
    ],
    ['is not there', () => respond('get', WALLET, null), /Wallet not found/],
    [
      'does not exist',
      () => respondError('get', WALLET, 404, 'Wallet not found'),
      /^Wallet not found\.$/
    ]
  ])('says so when the wallet %s', async (_, reply, message) => {
    reply()
    render(<RemoteWalletDetailPage />)
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  it('keeps the page, and what is being edited, when a later read fails', async () => {
    serve({ status: 'DISABLED' })
    render(<RemoteWalletDetailPage />)
    const panel = await screen.findByText('Forwarding')

    const failed = respondError('get', WALLET, 500, 'Down')
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(failed).toHaveLength(1))
    await settle()
    expect(panel).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()

    respondError('get', WALLET, 404, 'Wallet not found')
    window.dispatchEvent(new Event('online'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Wallet not found.'
    )
  })

  it('shows the wallet once a retry succeeds', async () => {
    respondError('get', WALLET, 500, 'Down')
    render(<RemoteWalletDetailPage />)
    const retry = await screen.findByRole('button', { name: 'Retry' })

    serve({ status: 'DISABLED' })
    await userEvent.click(retry)

    expect(await screen.findByText('Balance')).toBeVisible()
  })
})
