import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import { respond, respondError } from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { NewAddressDialog } from '@/components/wallet/new-address-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ADDRESSES = '/api/wallet/addresses'
const INVOICES = '/api/invoices'
const VERIFY = 'https://provider.example/verify/xyz'

const invoice = (overrides: object = {}) => ({
  id: 'inv-1',
  bolt11: 'lnbc210n1test',
  paymentHash: 'c'.repeat(64),
  amountSats: 21,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  ...overrides
})

type Props = Partial<React.ComponentProps<typeof NewAddressDialog>>
function mount(props: Props = {}) {
  const onOpenChange = vi.fn()
  const onCreated = vi.fn()
  const user = userEvent.setup()
  render(
    <NewAddressDialog
      open
      onOpenChange={onOpenChange}
      onCreated={onCreated}
      {...props}
    />
  )
  return {
    user,
    onOpenChange,
    onCreated,
    async submit(username: string) {
      await user.type(screen.getByLabelText('Username'), username)
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled()
      )
      await user.click(screen.getByRole('button', { name: 'Create' }))
    }
  }
}

beforeEach(() => {
  sessionStorage.clear()
  clearApiCache()
  resetPage()
  respond('get', '/api/settings', { domain: 'wallet.test' })
  respond('get', '/api/lightning-addresses/check', { available: true })
  respond('post', ADDRESSES, { username: 'satoshi' })
})

describe('NewAddressDialog: once the address is registered', () => {
  it('goes to its settings with the button', async () => {
    const { submit, user, onOpenChange, onCreated } = mount()
    await submit('Satoshi')
    expect(await screen.findByText('Address registered.')).toBeVisible()
    expect(onCreated).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Configure' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(nav.router.push).toHaveBeenCalledExactlyOnceWith(
      '/admin/addresses/satoshi'
    )
  })

  it('goes there with Enter too, wherever the focus is, and with no other key', async () => {
    const { submit, user } = mount()
    await submit('satoshi')
    await screen.findByText('Address registered.')

    screen.getByRole('dialog').focus()
    await user.keyboard('a')
    expect(nav.router.push).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(nav.router.push).toHaveBeenCalledExactlyOnceWith(
      '/admin/addresses/satoshi'
    )
  })

  it('hands the whole address over when the caller decides what is next', async () => {
    const onSuccessAction = vi.fn()
    const { submit, user } = mount({ onSuccessAction })
    await submit('satoshi')

    await user.click(await screen.findByRole('button', { name: 'Configure' }))
    expect(onSuccessAction).toHaveBeenCalledExactlyOnceWith(
      'satoshi@wallet.test'
    )
    expect(nav.router.push).not.toHaveBeenCalled()
  })

  it('leaves by itself when told to, and not before its time', async () => {
    const onSuccessAutoAdvance = vi.fn()
    const { submit, user } = mount({
      successAutoAdvanceMs: 150,
      onSuccessAutoAdvance
    })
    await submit('satoshi')
    expect(
      await screen.findByText('Taking you to your dashboard…')
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Configure' })).toBeNull()
    await user.keyboard('{Enter}')
    expect(nav.router.push).not.toHaveBeenCalled()
    expect(onSuccessAutoAdvance).not.toHaveBeenCalled()

    await waitFor(() => expect(onSuccessAutoAdvance).toHaveBeenCalledOnce())
  })
})

describe('NewAddressDialog: a registration that is paid', () => {
  beforeEach(() => {
    respondError('post', ADDRESSES, 402, 'Registration requires payment.')
  })

  it('shows what to pay, and Escape goes back to the name instead of closing', async () => {
    respond('post', INVOICES, invoice())
    const { submit, user, onOpenChange } = mount()
    await submit('satoshi')
    expect(await screen.findByText(/satoshi@wallet\.test/)).toBeVisible()
    expect(screen.getByText('Waiting for payment…')).toBeVisible()
    expect(screen.queryByText(/^Payment detected/)).toBeNull()
    // No wallet extension in this browser.
    expect(screen.queryByRole('button', { name: /with wallet/i })).toBeNull()

    await user.keyboard('{Escape}')
    expect(await screen.findByLabelText('Username')).toHaveValue('satoshi')
    expect(onOpenChange).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('says why there is no invoice, and tries again', async () => {
    respondError('post', INVOICES, 503, 'The provider is down')
    const { submit, user } = mount()
    await submit('satoshi')
    expect(await screen.findByText('The provider is down')).toBeVisible()

    respond('post', INVOICES, invoice())
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(
      await screen.findByRole('button', { name: 'Copy invoice' })
    ).toBeVisible()
    expect(screen.queryByText('The provider is down')).toBeNull()
  })

  it('replaces the code of an expired invoice by a way to get another', async () => {
    respond('post', INVOICES, seen =>
      seen.length === 1
        ? invoice({
            verify: VERIFY,
            expiresAt: new Date(Date.now() - 1000).toISOString()
          })
        : invoice({ id: 'inv-2' })
    )
    // The provider is another origin, and says that nobody paid.
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*'
    }
    server.use(
      http.options(VERIFY, () => new HttpResponse(null, { headers })),
      http.get(VERIFY, () => HttpResponse.json({ settled: false }, { headers }))
    )
    const { submit, user } = mount()
    await submit('satoshi')

    const another = await screen.findByRole('button', {
      name: 'Generate new invoice'
    })
    expect(screen.queryByRole('button', { name: 'Copy invoice' })).toBeNull()
    await user.click(another)
    expect(
      await screen.findByRole('button', { name: 'Copy invoice' })
    ).toBeVisible()
  })
})
