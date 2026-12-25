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

import { VoucherSettingsDialog } from '@/components/admin/vouchers/voucher-settings-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const SETTINGS_PATH = '/api/wallet/vouchers/settings'
const NPUB_A = 'npub1' + 'a'.repeat(58)
const NPUB_B = 'npub1' + 'b'.repeat(58)

// Transfers on, unlike the empty form: seeing them on means the answer landed.
const ANYONE = { policy: 'ANYONE', allowVouchers: true, allowlist: [] }
const ALLOWLIST = {
  policy: 'ALLOWLIST',
  allowVouchers: true,
  allowlist: [{ pubkey: 'a'.repeat(64), npub: NPUB_A }]
}

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  render(<VoucherSettingsDialog />)
  await user.click(
    await screen.findByRole('button', { name: 'Deposit settings' })
  )
  return screen.findByRole('dialog', { name: 'Voucher deposits' })
}

const loaded = () =>
  waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked())

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('VoucherSettingsDialog', () => {
  it('opens on the saved policy and saves a change of who may deposit', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ANYONE)
    const saves = respond('put', SETTINGS_PATH, ANYONE)
    await openDialog(user)

    await loaded()
    expect(screen.getByRole('radio', { name: /^Anyone/ })).toBeChecked()
    // The allowlist editor only belongs to the allowlist policy.
    expect(screen.queryByLabelText('Allowed senders')).toBeNull()

    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Deposit settings saved')
    )
    expect(saves).toHaveLength(1)
    expect(saves[0].body).toEqual({
      policy: 'ANYONE',
      allowVouchers: false,
      allowlist: []
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('warns that an empty allowlist locks every depositor out', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ANYONE)
    await openDialog(user)
    await loaded()

    await user.click(
      screen.getByRole('radio', { name: /^Only these services/ })
    )

    expect(
      screen.getByText('No senders yet — nobody can deposit vouchers to you.')
    ).toBeInTheDocument()
  })

  it('adds senders with the button or Enter, ignores repeats and removes on request', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ALLOWLIST)
    const saves = respond('put', SETTINGS_PATH, ALLOWLIST)
    await openDialog(user)

    const input = await screen.findByLabelText('Allowed senders')
    // A long key is shortened for display; the whole key is what gets saved.
    expect(
      screen.getByText(`${NPUB_A.slice(0, 14)}…${NPUB_A.slice(-6)}`)
    ).toBeInTheDocument()

    await user.type(input, 'shop@example.com{Enter}')
    expect(input).toHaveValue('')
    expect(screen.getByText('shop@example.com')).toBeInTheDocument()

    await user.type(input, '  shop@example.com  ')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getAllByText('shop@example.com')).toHaveLength(1)

    await user.type(input, NPUB_B)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('button', { name: `Remove ${NPUB_A}` }))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0].body).toEqual({
      policy: 'ALLOWLIST',
      allowVouchers: true,
      allowlist: ['shop@example.com', NPUB_B]
    })
  })

  it('includes a sender that was typed but not added yet when saving', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ALLOWLIST)
    const saves = respond('put', SETTINGS_PATH, ALLOWLIST)
    await openDialog(user)

    await user.type(
      await screen.findByLabelText('Allowed senders'),
      'late@example.com'
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0].body).toMatchObject({
      allowlist: [NPUB_A, 'late@example.com']
    })
  })

  it('names the senders the server could not resolve and keeps the form open', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ALLOWLIST)
    server.use(
      http.put(`*${SETTINGS_PATH}`, () =>
        HttpResponse.json(
          {
            error: {
              message: 'Some senders could not be resolved',
              code: 'VALIDATION_ERROR',
              details: {
                unresolved: ['ghost@example.com', 'nobody@nowhere.io']
              }
            }
          },
          { status: 400 }
        )
      )
    )
    await openDialog(user)
    await screen.findByLabelText('Allowed senders')

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Couldn’t resolve: ghost@example.com, nobody@nowhere.io'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('shows the server’s message for any other failure to save', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ANYONE)
    respondError(
      'put',
      SETTINGS_PATH,
      403,
      'Not allowed to change this',
      'FORBIDDEN'
    )
    await openDialog(user)
    await loaded()

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Not allowed to change this')
    )
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('forgets a cancelled edit the next time it opens', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ANYONE)
    const saves = respond('put', SETTINGS_PATH, ANYONE)
    await openDialog(user)
    await loaded()

    await user.click(
      screen.getByRole('radio', { name: /^Only these services/ })
    )
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByRole('button', { name: 'Deposit settings' }))

    await loaded()
    expect(screen.getByRole('radio', { name: /^Anyone/ })).toBeChecked()
    await settle()
    expect(saves).toHaveLength(0)
  })

  it('cannot overwrite settings it could not read', async () => {
    const user = userEvent.setup()
    respondError('get', SETTINGS_PATH, 500, 'Something broke')
    const saves = respond('put', SETTINGS_PATH, ANYONE)
    await openDialog(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something broke'
    )
    expect(screen.queryByRole('radio')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await settle()
    expect(saves).toHaveLength(0)

    respond('get', SETTINGS_PATH, ALLOWLIST)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0].body).toEqual({
      policy: 'ALLOWLIST',
      allowVouchers: true,
      allowlist: [NPUB_A]
    })
  })

  it('cannot be saved before the stored settings arrive', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    server.use(
      http.get(`*${SETTINGS_PATH}`, async () => {
        await gate
        return HttpResponse.json(ALLOWLIST)
      })
    )
    await openDialog(user)

    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    release()
    await loaded()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('disables Save and Cancel while the settings are being saved', async () => {
    const user = userEvent.setup()
    respond('get', SETTINGS_PATH, ANYONE)
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.put(`*${SETTINGS_PATH}`, async () => {
        received += 1
        await gate
        return HttpResponse.json(ANYONE)
      })
    )
    await openDialog(user)
    await loaded()

    const save = screen.getByRole('button', { name: 'Save' })
    await user.click(save)

    await waitFor(() => expect(save).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.click(save)
    await settle()
    expect(received).toBe(1)

    release()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  })
})
