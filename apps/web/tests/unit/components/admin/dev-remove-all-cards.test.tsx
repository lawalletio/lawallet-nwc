import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { DevRemoveAllCards } from '@/components/admin/dev-remove-all-cards'

const PATH = '/api/dev/cards'

async function openConfirmation(user: ReturnType<typeof userEvent.setup>) {
  const onRemoved = vi.fn()
  render(<DevRemoveAllCards onRemoved={onRemoved} />)
  await user.click(screen.getByRole('button', { name: 'Remove all cards' }))
  const dialog = within(await screen.findByRole('alertdialog'))
  return { onRemoved, dialog }
}

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('DevRemoveAllCards', () => {
  it('asks for confirmation before deleting anything', async () => {
    const user = userEvent.setup()
    const seen = respond('delete', PATH, { deleted: { cards: 3 } })

    const { dialog, onRemoved } = await openConfirmation(user)

    expect(
      dialog.getByRole('heading', { name: 'Remove all cards?' })
    ).toBeInTheDocument()
    expect(dialog.getByText(/This cannot\s+be undone/)).toBeInTheDocument()
    await settle()
    expect(seen).toHaveLength(0)
    expect(onRemoved).not.toHaveBeenCalled()
  })

  it('deletes nothing when the confirmation is cancelled', async () => {
    const user = userEvent.setup()
    const seen = respond('delete', PATH, { deleted: { cards: 3 } })
    const { dialog, onRemoved } = await openConfirmation(user)

    await user.click(dialog.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(seen).toHaveLength(0)
    expect(onRemoved).not.toHaveBeenCalled()
  })

  it('wipes the cards once confirmed, reports how many and tells the page to reload', async () => {
    const user = userEvent.setup()
    const seen = respond('delete', PATH, { deleted: { cards: 3 } })
    const { dialog, onRemoved } = await openConfirmation(user)

    await user.click(dialog.getByRole('button', { name: 'Remove all' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Removed 3 card(s)')
    )
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('DELETE')
    expect(onRemoved).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('reports zero when the server does not say how many were removed', async () => {
    const user = userEvent.setup()
    respond('delete', PATH, {})
    const { dialog } = await openConfirmation(user)

    await user.click(dialog.getByRole('button', { name: 'Remove all' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Removed 0 card(s)')
    )
  })

  it('cannot be confirmed twice or cancelled while the wipe is in flight', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let requests = 0
    server.use(
      http.delete(`*${PATH}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json({ deleted: { cards: 1 } })
      })
    )
    const { dialog } = await openConfirmation(user)

    const confirm = dialog.getByRole('button', { name: 'Remove all' })
    await user.click(confirm)

    await waitFor(() => expect(confirm).toBeDisabled())
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.click(confirm)
    release()

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    expect(requests).toBe(1)
  })

  it('says so and keeps the dialog open when dev routes are off', async () => {
    const user = userEvent.setup()
    respondError('delete', PATH, 404, 'Not found')
    const { dialog, onRemoved } = await openConfirmation(user)

    await user.click(dialog.getByRole('button', { name: 'Remove all' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to remove cards (404)')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    // Ready for another try.
    expect(dialog.getByRole('button', { name: 'Remove all' })).toBeEnabled()
  })
})
