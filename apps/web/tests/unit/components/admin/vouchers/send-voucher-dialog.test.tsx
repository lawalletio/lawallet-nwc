import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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

import { SendVoucherDialog } from '@/components/admin/vouchers/send-voucher-dialog'
import { writeAvatar } from '@/lib/client/cache/avatar-cache'
import { __resetContactsCacheForTests } from '@/lib/client/contacts-store'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { Voucher } from '@/lib/client/hooks/use-vouchers'

const SEND_PATH = '/api/wallet/vouchers/v_1/send'

const VOUCHER = {
  id: 'v_1',
  name: 'Free espresso',
  status: 'MINTED',
  refreshUrl: 'https://coupons.example/refresh'
} as Voucher

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  const onSent = vi.fn()
  render(<SendVoucherDialog voucher={VOUCHER} onSent={onSent} />)
  await user.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByRole('dialog', { name: 'Send voucher' })
  return { onSent }
}

async function fillAndContinue(
  user: ReturnType<typeof userEvent.setup>,
  address = 'alice@wallet.example'
) {
  await user.click(screen.getByLabelText('Recipient'))
  await user.paste(address)
  await user.click(screen.getByRole('button', { name: 'Continue' }))
  await screen.findByRole('dialog', { name: 'Send this voucher?' })
}

beforeEach(() => {
  window.localStorage.clear()
  __resetContactsCacheForTests()
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  respond('get', '/api/users/me', { lightningAddress: 'me@lawallet.io' })
  // The field looks a typed address up for an avatar: a cached miss keeps
  // that lookup off the network.
  writeAvatar('alice@wallet.example', { avatarUrl: null, name: null })
})

describe('SendVoucherDialog', () => {
  it('asks for a lightning address before it lets the send continue', async () => {
    const user = userEvent.setup()
    await openDialog(user)

    expect(
      screen.getByText('Hand “Free espresso” to someone by lightning address.')
    ).toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Continue' })
    expect(next).toBeDisabled()

    await user.type(screen.getByLabelText('Recipient'), 'alice')
    expect(next).toBeDisabled()

    await user.type(screen.getByLabelText('Recipient'), '@wallet.example')
    expect(next).toBeEnabled()
  })

  it('sends only after the irreversible-send warning is confirmed', async () => {
    const user = userEvent.setup()
    const sends = respond('post', SEND_PATH, { voucher: VOUCHER })
    const { onSent } = await openDialog(user)

    await user.type(
      screen.getByLabelText('Message (optional)'),
      '  for the coffee  '
    )
    await fillAndContinue(user)

    const dialog = screen.getByRole('dialog', { name: 'Send this voucher?' })
    expect(dialog).toHaveTextContent('This cannot be undone.')
    expect(dialog).toHaveTextContent(
      'Free espresso goes to alice@wallet.example.'
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Once the recipient takes it you cannot get it back, even if they say it failed.'
    )
    await settle()
    expect(sends).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Send it' }))

    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1))
    expect(sends).toHaveLength(1)
    expect(sends[0].body).toEqual({
      address: 'alice@wallet.example',
      comment: 'for the coffee'
    })
    expect(toast.success).toHaveBeenCalledWith('Sent to alice@wallet.example')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('sends no message field when none was written', async () => {
    const user = userEvent.setup()
    const sends = respond('post', SEND_PATH, { voucher: VOUCHER })
    const { onSent } = await openDialog(user)

    await fillAndContinue(user)
    await user.click(screen.getByRole('button', { name: 'Send it' }))

    await waitFor(() => expect(onSent).toHaveBeenCalled())
    expect(sends[0].body).toEqual({ address: 'alice@wallet.example' })
  })

  it('goes back to the form with the address kept, and sends nothing', async () => {
    const user = userEvent.setup()
    const sends = respond('post', SEND_PATH, { voucher: VOUCHER })
    await openDialog(user)

    await fillAndContinue(user)
    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(
      await screen.findByRole('dialog', { name: 'Send voucher' })
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Recipient')).toHaveValue(
      'alice@wallet.example'
    )
    await settle()
    expect(sends).toHaveLength(0)
  })

  it('reports why the send was refused and returns to the form without closing', async () => {
    const user = userEvent.setup()
    respondError(
      'post',
      SEND_PATH,
      502,
      'The recipient does not accept vouchers',
      'RECIPIENT_REFUSED'
    )
    const { onSent } = await openDialog(user)

    await fillAndContinue(user)
    await user.click(screen.getByRole('button', { name: 'Send it' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'The recipient does not accept vouchers'
      )
    )
    expect(onSent).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(
      await screen.findByRole('dialog', { name: 'Send voucher' })
    ).toBeInTheDocument()
  })

  it('locks the confirmation while the voucher is being sent so it goes out once', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.post(`*${SEND_PATH}`, async () => {
        received += 1
        await gate
        return HttpResponse.json({ voucher: VOUCHER })
      })
    )
    const { onSent } = await openDialog(user)

    await fillAndContinue(user)
    const send = screen.getByRole('button', { name: 'Send it' })
    await user.click(send)

    await waitFor(() => expect(send).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    await user.click(send)
    // Escape must not dismiss a send that is already on its way.
    await user.keyboard('{Escape}')
    await settle()
    expect(received).toBe(1)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    release()
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1))
    expect(received).toBe(1)
  })

  it('starts empty again after a cancelled send', async () => {
    const user = userEvent.setup()
    await openDialog(user)

    await user.click(screen.getByLabelText('Recipient'))
    await user.paste('alice@wallet.example')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByLabelText('Recipient')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })
})
