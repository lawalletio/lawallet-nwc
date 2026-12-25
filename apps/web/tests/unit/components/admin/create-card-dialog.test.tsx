import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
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

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

import { CreateCardDialog } from '@/components/admin/create-card-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const CARDS = '/api/cards'
const DESIGNS = '/api/card-designs/list'
const UID = '04:AB:CD:EF:12:34:56'
const INVALID_HINT = /Enter a 4- or 7-byte hex UID/

const design = (id: string, description: string | null, archived = false) => ({
  id,
  description,
  imageUrl: `https://blossom.test/${id}.png`,
  createdAt: '2026-10-01T00:00:00.000Z',
  archivedAt: archived ? '2026-10-02T00:00:00.000Z' : null
})

async function openDialog(onSuccess = vi.fn()) {
  const user = userEvent.setup()
  render(<CreateCardDialog onSuccess={onSuccess} />)
  await user.click(screen.getByRole('button', { name: 'Add card' }))
  const dialog = await screen.findByRole('dialog', { name: 'Create new card' })
  return {
    user,
    onSuccess,
    dialog,
    cardId: within(dialog).getByLabelText('Card ID'),
    create: within(dialog).getByRole('button', { name: 'Create card' })
  }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  push.mockReset()
  respond('get', DESIGNS, [])
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('CreateCardDialog', () => {
  describe('the card UID', () => {
    it('has nothing to create until a UID is typed', async () => {
      const created = respond('post', CARDS, { id: 'new-card' })
      const { user, create, cardId } = await openDialog()

      expect(create).toBeDisabled()
      await user.type(cardId, '   ')
      expect(create).toBeDisabled()
      await user.type(cardId, '{Enter}')
      await settle()

      expect(created).toHaveLength(0)
    })

    it.each(['04:AB:CD', 'not-a-uid', '04ABCDEF12345', '04ABCDEF1234567890'])(
      'refuses "%s" with a format hint and creates nothing',
      async value => {
        const created = respond('post', CARDS, { id: 'new-card' })
        const { user, create, cardId, dialog } = await openDialog()

        await user.type(cardId, value)

        expect(within(dialog).getByText(INVALID_HINT)).toBeInTheDocument()
        expect(cardId).toHaveAttribute('aria-invalid', 'true')
        expect(create).toBeDisabled()
        await user.type(cardId, '{Enter}')
        await settle()
        expect(created).toHaveLength(0)
      }
    )

    it('snaps a pasted UID to its canonical form when the field is left', async () => {
      const { user, cardId, dialog } = await openDialog()

      await user.type(cardId, '04abcdef123456')
      await user.tab()

      expect(cardId).toHaveValue(UID)
      expect(within(dialog).queryByText(INVALID_HINT)).toBeNull()
    })

    it('leaves an unrecognised UID as typed so it can be corrected', async () => {
      const { user, cardId } = await openDialog()

      await user.type(cardId, '04abcd')
      await user.tab()

      expect(cardId).toHaveValue('04abcd')
    })
  })

  describe('creating', () => {
    it('creates the card under its canonical UID and opens its detail page', async () => {
      const created = respond('post', CARDS, { id: 'new-card' })
      const { user, onSuccess, cardId } = await openDialog()

      // Enter, not a click: leaving the field would rewrite the UID by itself.
      await user.type(cardId, ' 04abcdef {Enter}')

      await waitFor(() =>
        expect(push).toHaveBeenCalledWith('/admin/cards/new-card')
      )
      expect(created.map(r => r.body)).toEqual([{ id: '04:AB:CD:EF' }])
      expect(toast.success).toHaveBeenCalledWith('Card created successfully')
      expect(onSuccess).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('starts empty again after a card was created', async () => {
      respond('post', CARDS, { id: 'new-card' })
      const { user, cardId, create } = await openDialog()
      await user.type(cardId, UID)
      await user.click(create)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

      await user.click(screen.getByRole('button', { name: 'Add card' }))

      expect(await screen.findByLabelText('Card ID')).toHaveValue('')
    })

    it('keeps the form and reports the reason when the UID already exists', async () => {
      respondError('post', CARDS, 409, 'A card with this UID already exists')
      const { user, onSuccess, cardId, create } = await openDialog()

      await user.type(cardId, UID)
      await user.click(create)

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'A card with this UID already exists'
        )
      )
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(cardId).toHaveValue(UID)
      expect(push).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('cannot be submitted twice while the card is being created', async () => {
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      let requests = 0
      server.use(
        http.post(`*${CARDS}`, async () => {
          requests += 1
          await gate
          return HttpResponse.json({ id: 'new-card' })
        })
      )
      const { user, cardId, create, dialog } = await openDialog()

      await user.type(cardId, UID)
      await user.click(create)

      const creating = await within(dialog).findByRole('button', {
        name: 'Creating...'
      })
      expect(creating).toBeDisabled()
      expect(cardId).toBeDisabled()
      expect(
        within(dialog).getByRole('button', { name: 'Cancel' })
      ).toBeDisabled()
      await user.click(creating)
      release()

      await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
      expect(requests).toBe(1)
    })

    it('creates nothing when cancelled', async () => {
      const created = respond('post', CARDS, { id: 'new-card' })
      const { user, cardId, dialog } = await openDialog()

      await user.type(cardId, UID)
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(created).toHaveLength(0)
      expect(push).not.toHaveBeenCalled()
    })
  })

  describe('choosing a design', () => {
    beforeEach(() => {
      respond('get', DESIGNS, [
        design('d-orange', 'Orange'),
        design('d-retired', 'Retired', true),
        design('d-unnamed', null)
      ])
    })

    it('offers the active designs only, falling back to the id of an unnamed one', async () => {
      const { user, dialog } = await openDialog()

      await user.click(within(dialog).getByRole('combobox'))

      await screen.findByRole('option', { name: 'Orange' })
      expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([
        'Orange',
        'd-unnamed'
      ])
    })

    it('previews the chosen design and creates the card with it', async () => {
      const created = respond('post', CARDS, { id: 'new-card' })
      const { user, dialog, cardId, create } = await openDialog()

      await user.click(within(dialog).getByRole('combobox'))
      await user.click(await screen.findByRole('option', { name: 'Orange' }))

      expect(
        await within(dialog).findByRole('img', { name: 'Orange' })
      ).toHaveAttribute('src', 'https://blossom.test/d-orange.png')
      await user.type(cardId, UID)
      await user.click(create)

      await waitFor(() => expect(created).toHaveLength(1))
      expect(created[0].body).toEqual({ id: UID, designId: 'd-orange' })
    })
  })

  describe('scanning the UID over NFC', () => {
    it('explains that this browser cannot scan instead of opening the scanner', async () => {
      const { user, dialog } = await openDialog()

      await user.click(
        within(dialog).getByRole('button', { name: 'Scan NFC card' })
      )

      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining('Web NFC isn’t available in this browser')
      )
      expect(screen.queryByText('Waiting for a card…')).toBeNull()
    })

    it('fills the card UID from the scanned tag', async () => {
      let tagRead!: (event: { serialNumber: string }) => void
      vi.stubGlobal(
        'NDEFReader',
        class {
          scan = async () => {}
          removeEventListener() {}
          addEventListener(type: string, listener: typeof tagRead) {
            if (type === 'reading') tagRead = listener
          }
        }
      )
      const { user, dialog, cardId } = await openDialog()

      await user.click(
        within(dialog).getByRole('button', { name: 'Scan NFC card' })
      )
      await screen.findByText('Waiting for a card…')
      act(() => tagRead({ serialNumber: '04:ab:cd:ef:12:34:56' }))

      await waitFor(() => expect(cardId).toHaveValue(UID))
      expect(toast.success).toHaveBeenCalledWith(`Card detected: ${UID}`)
      await waitFor(() =>
        expect(screen.queryByText('Waiting for a card…')).toBeNull()
      )
    })
  })
})
