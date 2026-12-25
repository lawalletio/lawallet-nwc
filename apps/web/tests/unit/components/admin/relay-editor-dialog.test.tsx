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

import { RelayEditorDialog } from '@/components/admin/relay-editor-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const RELAYS = '/api/users/user-1/relays'

function renderDialog(relays: string[] = []) {
  const props = {
    onOpenChange: vi.fn(),
    onSaved: vi.fn(),
    userId: 'user-1',
    relays
  }
  const view = render(<RelayEditorDialog open {...props} />)
  return {
    ...props,
    reopen() {
      view.rerender(<RelayEditorDialog open={false} {...props} />)
      view.rerender(<RelayEditorDialog open {...props} />)
    }
  }
}

const rows = () => screen.getAllByPlaceholderText('wss://relay.example.com')
const values = () => rows().map(row => (row as HTMLInputElement).value)
const save = () => screen.getByRole('button', { name: 'Save relays' })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('RelayEditorDialog', () => {
  it('starts from the relays the user already has', () => {
    renderDialog(['wss://nos.lol', 'wss://relay.damus.io'])

    expect(values()).toEqual(['wss://nos.lol', 'wss://relay.damus.io'])
  })

  it('starts with one empty row when the user has no relays', () => {
    renderDialog()

    expect(values()).toEqual([''])
  })

  it.each([
    'https://relay.example.com',
    'relay.example.com',
    'wss://',
    'not a url'
  ])('refuses to save "%s" as a relay', async value => {
    const sent = respond('put', RELAYS, { relays: [] })
    const user = userEvent.setup()
    const { onSaved } = renderDialog()

    await user.type(rows()[0], value)

    expect(rows()[0]).toHaveAttribute('aria-invalid', 'true')
    expect(save()).toBeDisabled()
    await user.click(save())
    await settle()
    expect(sent).toHaveLength(0)
    expect(onSaved).not.toHaveBeenCalled()
  })

  it.each(['wss://relay.example.com', 'ws://localhost:7777'])(
    'accepts "%s" as a relay',
    async value => {
      const user = userEvent.setup()
      renderDialog()

      await user.type(rows()[0], value)

      expect(rows()[0]).not.toHaveAttribute('aria-invalid')
      expect(save()).toBeEnabled()
    }
  )

  it('lets the user fix an invalid relay and save again', async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.type(rows()[0], 'relay.example.com')
    expect(save()).toBeDisabled()
    await user.clear(rows()[0])
    await user.type(rows()[0], 'wss://relay.example.com')

    expect(save()).toBeEnabled()
  })

  it('saves the list, hands it to the caller and closes', async () => {
    const sent = respond('put', RELAYS, { relays: [] })
    const user = userEvent.setup()
    const { onSaved, onOpenChange } = renderDialog(['wss://nos.lol'])

    await user.click(screen.getByRole('button', { name: 'Add relay' }))
    await user.type(rows()[1], ' wss://relay.example.com ')
    await user.click(save())

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    const saved = ['wss://nos.lol', 'wss://relay.example.com']
    expect(sent.map(r => r.body)).toEqual([{ relays: saved }])
    expect(onSaved).toHaveBeenCalledWith(saved)
    expect(toast.success).toHaveBeenCalledWith('Saved 2 relays')
  })

  it('sends a relay entered twice only once, whatever its case or trailing slash', async () => {
    const sent = respond('put', RELAYS, { relays: [] })
    const user = userEvent.setup()
    const { onSaved } = renderDialog(['wss://nos.lol'])

    await user.click(screen.getByRole('button', { name: 'Add relay' }))
    await user.type(rows()[1], 'WSS://NOS.LOL/')
    await user.click(save())

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(['wss://nos.lol']))
    expect(sent.map(r => r.body)).toEqual([{ relays: ['wss://nos.lol'] }])
    expect(toast.success).toHaveBeenCalledWith('Saved 1 relay')
  })

  it('clears the relay list when every row is removed', async () => {
    const sent = respond('put', RELAYS, { relays: [] })
    const user = userEvent.setup()
    const { onSaved } = renderDialog(['wss://nos.lol', 'wss://relay.damus.io'])

    const removeFirst = () =>
      user.click(screen.getAllByRole('button', { name: 'Remove relay' })[0])
    await removeFirst()
    expect(values()).toEqual(['wss://relay.damus.io'])
    await removeFirst()
    // The last row is emptied, never removed: there is always one to type in.
    expect(values()).toEqual([''])
    await user.click(save())

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith([]))
    expect(sent.map(r => r.body)).toEqual([{ relays: [] }])
    expect(toast.success).toHaveBeenCalledWith('Relays cleared')
  })

  it('does not stack empty rows when Add relay is pressed repeatedly', async () => {
    const user = userEvent.setup()
    renderDialog(['wss://nos.lol'])

    await user.click(screen.getByRole('button', { name: 'Add relay' }))
    await user.click(screen.getByRole('button', { name: 'Add relay' }))

    expect(values()).toEqual(['wss://nos.lol', ''])
  })

  it('adds a suggested relay in one tap and stops suggesting it', async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByRole('button', { name: 'lacrypta.ar' }))

    expect(values()).toEqual(['wss://lacrypta.ar'])
    expect(screen.queryByRole('button', { name: 'lacrypta.ar' })).toBeNull()
    expect(screen.getByRole('button', { name: 'nos.lol' })).toBeInTheDocument()
  })

  it('does not suggest a relay the user already has', () => {
    renderDialog(['WSS://NOS.LOL/'])

    expect(screen.queryByRole('button', { name: 'nos.lol' })).toBeNull()
  })

  it('warns once the list reaches seven relays', async () => {
    const user = userEvent.setup()
    renderDialog([
      'wss://a.example',
      'wss://b.example',
      'wss://c.example',
      'wss://d.example',
      'wss://e.example',
      'wss://f.example'
    ])

    expect(
      screen.getByText('Tip: keep it under 7 relays for faster publishing.')
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'nos.lol' }))

    expect(screen.getByText(/You have 7 relays/)).toBeInTheDocument()
    // Guidance, not a cap: the list can still be saved.
    expect(save()).toBeEnabled()
  })

  it('keeps the edits and reports the reason when the server rejects the list', async () => {
    respondError('put', RELAYS, 400, 'Too many relays')
    const user = userEvent.setup()
    const { onSaved, onOpenChange } = renderDialog(['wss://nos.lol'])

    await user.click(save())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Too many relays')
    )
    expect(onSaved).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(values()).toEqual(['wss://nos.lol'])
  })

  it('cannot be saved twice while the request is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let requests = 0
    server.use(
      http.put(`*${RELAYS}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json({ relays: [] })
      })
    )
    const user = userEvent.setup()
    const { onSaved } = renderDialog(['wss://nos.lol'])

    await user.click(save())
    const saving = await screen.findByRole('button', { name: 'Saving…' })
    expect(saving).toBeDisabled()
    await user.click(saving)
    release()

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(requests).toBe(1)
  })

  it('closes without saving on Cancel and forgets the edit on the next open', async () => {
    const sent = respond('put', RELAYS, { relays: [] })
    const user = userEvent.setup()
    const { onOpenChange, onSaved, reopen } = renderDialog(['wss://nos.lol'])

    await user.type(rows()[0], '-typo')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    reopen()

    expect(values()).toEqual(['wss://nos.lol'])
    expect(sent).toHaveLength(0)
    expect(onSaved).not.toHaveBeenCalled()
  })
})
