import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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

import { CreateWithdrawLinkDialog } from '@/components/admin/withdraw-links/create-withdraw-link-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const NOW = new Date('2026-08-10T12:00:00.000Z')
const HOUR = 3_600_000

const WALLETS = [
  {
    id: 'w-second',
    name: 'Tips',
    type: 'NWC',
    status: 'ACTIVE',
    isDefault: false
  },
  {
    id: 'w-main',
    name: 'Main wallet',
    type: 'NWC',
    status: 'ACTIVE',
    isDefault: true
  },
  {
    id: 'w-off',
    name: 'Retired',
    type: 'NWC',
    status: 'DISABLED',
    isDefault: false
  }
]

const CREATED = {
  id: 'wl_1',
  walletId: 'w-main',
  amountSats: 2100,
  status: 'ACTIVE',
  shareUrl: 'https://sats.example/w/token',
  landingUrl: 'https://sats.example/w/token',
  lnurl: 'lnurl1test'
}

/** `datetime-local` wants local wall time, like the dialog writes it. */
function localInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  const onCreated = vi.fn()
  render(<CreateWithdrawLinkDialog onCreated={onCreated} />)
  await user.click(screen.getByRole('button', { name: 'New link' }))
  await screen.findByRole('dialog', { name: 'New withdraw link' })
  return { onCreated }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  respond('get', '/api/remote-wallets', WALLETS)
  respond('get', '/api/remote-wallets/w-main/balance', { balanceSats: 5000 })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CreateWithdrawLinkDialog', () => {
  it('pays from the primary wallet, shows its balance and waits for an amount', async () => {
    const user = userEvent.setup()
    await openDialog(user)

    expect(await screen.findByText('Balance: 5,000 sats')).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Pay from' })
    ).toHaveTextContent('Main wallet')
    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
    expect(
      screen.getByText(/Whoever holds the link can claim it/)
    ).toBeInTheDocument()
  })

  it('creates a one-day link from the primary wallet and hands it to the page', async () => {
    const user = userEvent.setup()
    const posts = respond('post', '/api/withdraw-links', CREATED)
    const { onCreated } = await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '2100')
    await user.type(screen.getByLabelText(/Note/), '  Happy birthday  ')
    await user.click(screen.getByRole('button', { name: 'Create link' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(CREATED))
    expect(posts).toHaveLength(1)
    expect(posts[0].body).toEqual({
      remoteWalletId: 'w-main',
      amountSats: 2100,
      expiresAt: new Date(NOW.getTime() + 24 * HOUR).toISOString(),
      description: 'Happy birthday'
    })
    expect(toast.success).toHaveBeenCalledWith('Withdraw link created')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('starts the next link from an empty form', async () => {
    const user = userEvent.setup()
    respond('post', '/api/withdraw-links', CREATED)
    const { onCreated } = await openDialog(user)
    await user.click(screen.getByRole('radio', { name: '7 days' }))
    await user.type(screen.getByLabelText('Amount'), '2100')
    await user.type(screen.getByLabelText(/Note/), 'Happy birthday')
    await user.click(screen.getByRole('button', { name: 'Create link' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole('button', { name: 'New link' }))

    expect(await screen.findByLabelText('Amount')).toHaveValue('')
    expect(screen.getByLabelText(/Note/)).toHaveValue('')
    expect(screen.getByRole('radio', { name: '1 day' })).toBeChecked()
  })

  it('pays from the wallet picked instead of the primary one', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets/w-second/balance', { balanceSats: 700 })
    const posts = respond('post', '/api/withdraw-links', CREATED)
    const { onCreated } = await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.click(screen.getByRole('combobox', { name: 'Pay from' }))
    await user.click(await screen.findByRole('option', { name: /Tips/ }))
    expect(await screen.findByText('Balance: 700 sats')).toBeInTheDocument()
    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('button', { name: 'Create link' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalled())
    expect(posts[0].body).toMatchObject({ remoteWalletId: 'w-second' })
  })

  it('keeps an unclear amount as it was typed and creates no link with it', async () => {
    const user = userEvent.setup()
    await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '2,1a00')

    expect(screen.getByLabelText('Amount')).toHaveValue('2,1a00')
    expect(screen.getByLabelText('Amount')).toBeInvalid()
    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
  })

  it.each([
    ['1000.00', '100000'],
    ['1.5', '15']
  ])('does not turn %s into %s sats', async (typed, joined) => {
    const user = userEvent.setup()
    await openDialog(user)

    await user.type(screen.getByLabelText('Amount'), typed)

    expect(screen.getByLabelText('Amount')).not.toHaveValue(joined)
  })

  it.each([
    ['1 hour', HOUR],
    ['7 days', 7 * 24 * HOUR],
    ['30 days', 30 * 24 * HOUR]
  ])(
    'sets the expiry %s from the moment of creation and sends no empty note',
    async (label, ms) => {
      const user = userEvent.setup()
      const posts = respond('post', '/api/withdraw-links', CREATED)
      const { onCreated } = await openDialog(user)
      await screen.findByText('Balance: 5,000 sats')

      await user.type(screen.getByLabelText('Amount'), '500')
      await user.click(screen.getByRole('radio', { name: label }))
      await user.click(screen.getByRole('button', { name: 'Create link' }))

      await waitFor(() => expect(onCreated).toHaveBeenCalled())
      expect(posts[0].body).toEqual({
        remoteWalletId: 'w-main',
        amountSats: 500,
        expiresAt: new Date(NOW.getTime() + ms).toISOString()
      })
    }
  )

  it('refuses a custom expiry less than five minutes away', async () => {
    const user = userEvent.setup()
    const posts = respond('post', '/api/withdraw-links', CREATED)
    await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('radio', { name: 'Custom' }))
    // The custom field opens a day ahead, which is fine.
    const field = screen.getByDisplayValue(
      localInput(new Date(NOW.getTime() + 24 * HOUR))
    )
    expect(screen.getByRole('button', { name: 'Create link' })).toBeEnabled()

    fireEvent.change(field, {
      target: { value: localInput(new Date(NOW.getTime() + 2 * 60_000)) }
    })

    expect(
      screen.getByText('Pick a time at least 5 minutes from now.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
    await settle()
    expect(posts).toHaveLength(0)
  })

  it('creates a link that expires at the custom time picked', async () => {
    const user = userEvent.setup()
    const posts = respond('post', '/api/withdraw-links', CREATED)
    const { onCreated } = await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')
    const custom = new Date(NOW.getTime() + 3 * HOUR)

    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('radio', { name: 'Custom' }))
    fireEvent.change(
      screen.getByDisplayValue(localInput(new Date(NOW.getTime() + 24 * HOUR))),
      { target: { value: localInput(custom) } }
    )
    await user.click(screen.getByRole('button', { name: 'Create link' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalled())
    expect(posts[0].body).toMatchObject({
      expiresAt: new Date(localInput(custom)).toISOString()
    })
  })

  it('warns that the wallet holds less than the amount but still lets the link be created', async () => {
    const user = userEvent.setup()
    await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '5000')
    expect(screen.queryByText(/More than this wallet holds/)).toBeNull()

    await user.type(screen.getByLabelText('Amount'), '1')

    expect(
      screen.getByText(/More than this wallet holds right now/)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create link' })).toBeEnabled()
  })

  it('does not show an unreachable wallet as empty', async () => {
    const user = userEvent.setup()
    const reads = respond('get', '/api/remote-wallets/w-main/balance', {
      balanceSats: 0,
      reachable: false
    })
    await openDialog(user)
    await waitFor(() => expect(reads).toHaveLength(1))
    await settle()

    expect(screen.queryByText('Balance: 0 sats')).toBeNull()
    expect(
      screen.getByText('Balance unavailable: the wallet did not answer.')
    ).toBeInTheDocument()
    await user.type(screen.getByLabelText('Amount'), '100')
    expect(screen.queryByText(/More than this wallet holds/)).toBeNull()
  })

  it.each([
    ['zero', '0'],
    ['more than a link may carry', '10000001']
  ])('does not allow an amount of %s', async (_label, amount) => {
    const user = userEvent.setup()
    await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), amount)

    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
  })

  it('shows the server’s reason and keeps the form open when creation fails', async () => {
    const user = userEvent.setup()
    respondError(
      'post',
      '/api/withdraw-links',
      400,
      'This wallet cannot send payments',
      'WALLET_NOT_ELIGIBLE'
    )
    const { onCreated } = await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('button', { name: 'Create link' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This wallet cannot send payments'
      )
    )
    expect(onCreated).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByLabelText('Amount')).toHaveValue('500')
  })

  it('locks the form while the link is being created so it cannot be created twice', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.post('*/api/withdraw-links', async () => {
        received += 1
        await gate
        return HttpResponse.json(CREATED)
      })
    )
    const { onCreated } = await openDialog(user)
    await screen.findByText('Balance: 5,000 sats')

    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('button', { name: 'Create link' }))

    const busy = await screen.findByRole('button', { name: 'Creating…' })
    expect(busy).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(screen.getByLabelText('Amount')).toBeDisabled()
    await user.click(busy)
    await settle()
    expect(received).toBe(1)

    release()
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(received).toBe(1)
  })

  it('cannot create a link when no wallet is active', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', [WALLETS[2]])
    await openDialog(user)

    const select = await screen.findByRole('combobox', { name: 'Pay from' })
    await waitFor(() => expect(select).toHaveTextContent('No active wallets'))
    expect(select).toBeDisabled()
    expect(
      screen.getByText('The wallet must be able to send payments.')
    ).toBeInTheDocument()

    await user.type(screen.getByLabelText('Amount'), '500')
    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
  })

  it('closes without creating anything when cancelled', async () => {
    const user = userEvent.setup()
    const posts = respond('post', '/api/withdraw-links', CREATED)
    const { onCreated } = await openDialog(user)

    await user.type(screen.getByLabelText('Amount'), '500')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settle()
    expect(posts).toHaveLength(0)
    expect(onCreated).not.toHaveBeenCalled()
  })
})
