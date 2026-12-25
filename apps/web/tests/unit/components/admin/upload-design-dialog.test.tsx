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

// The Blossom pipeline signs a Nostr event and PUTs over XHR to third-party
// servers; the dialog only depends on what the hook reports back.
const blossom = vi.hoisted(() => ({
  upload: vi.fn(),
  reset: vi.fn(),
  uploading: false,
  progress: 0
}))
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => ({ ...blossom, error: null })
}))

import { UploadDesignDialog } from '@/components/admin/upload-design-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const DESIGNS = '/api/card-designs'
const BLOB_URL = 'https://blossom.test/abc123.png'
const CREATED = {
  id: 'd1',
  description: 'Halving',
  imageUrl: BLOB_URL,
  createdAt: '2026-11-01T00:00:00.000Z'
}

const png = (name = 'halving.png', bytes = 1024) =>
  new File([new Uint8Array(bytes)], name, { type: 'image/png' })

function renderDialog() {
  const props = { onOpenChange: vi.fn(), onCreated: vi.fn() }
  render(<UploadDesignDialog open {...props} />)
  return props
}

/**
 * The picker is a hidden file input the "Upload" button opens. Clicking the
 * button the way a user does hands back the input it opened.
 */
async function pick(user: ReturnType<typeof userEvent.setup>, file: File) {
  let picker: HTMLInputElement | null = null
  const open = vi
    .spyOn(HTMLInputElement.prototype, 'click')
    .mockImplementation(function (this: HTMLInputElement) {
      picker = this
    })
  await user.click(
    screen.getAllByRole('button', { name: /^(Upload|Replace)$/ })[0]
  )
  open.mockRestore()
  if (!picker) throw new Error('The upload button did not open a file picker')
  await user.upload(picker, file)
}

const dropZone = () => screen.getByText(/^JPG, PNG or WebP/)
const submit = () => screen.getAllByRole('button', { name: 'Upload' }).at(-1)!
const nameField = () => screen.getByLabelText('Name')

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  blossom.upload.mockReset().mockResolvedValue({ url: BLOB_URL })
  blossom.reset.mockReset()
  blossom.uploading = false
  blossom.progress = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('UploadDesignDialog', () => {
  describe('choosing the image', () => {
    it.each([
      ['a GIF', new File(['gif'], 'anim.gif', { type: 'image/gif' })],
      ['a PDF', new File(['pdf'], 'card.pdf', { type: 'application/pdf' })],
      ['an SVG', new File(['<svg/>'], 'card.svg', { type: 'image/svg+xml' })]
    ])(
      'refuses %s and says which formats are accepted',
      async (_kind, file) => {
        const user = userEvent.setup()
        renderDialog()
        await user.type(nameField(), 'Halving')

        fireEvent.drop(dropZone(), { dataTransfer: { files: [file] } })

        expect(toast.error).toHaveBeenCalledWith(
          'Only JPG, PNG or WebP files are accepted.'
        )
        expect(screen.queryByText(file.name)).toBeNull()
        expect(submit()).toBeDisabled()
      }
    )

    it('refuses an image over 2MB and says so', async () => {
      const user = userEvent.setup()
      renderDialog()
      await user.type(nameField(), 'Halving')

      await pick(user, png('huge.png', 2 * 1024 * 1024 + 1))

      expect(toast.error).toHaveBeenCalledWith('File must be smaller than 2MB.')
      expect(screen.queryByText('huge.png')).toBeNull()
      expect(submit()).toBeDisabled()
    })

    it('accepts an image of exactly 2MB', async () => {
      const user = userEvent.setup()
      renderDialog()

      await pick(user, png('limit.png', 2 * 1024 * 1024))

      expect(screen.getByText('limit.png')).toBeInTheDocument()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('previews the picked image under its file name', async () => {
      const user = userEvent.setup()
      renderDialog()

      await pick(user, png())

      expect(screen.getByText('halving.png')).toBeInTheDocument()
      expect(
        screen.getByRole('img', { name: 'Design preview' })
      ).toBeInTheDocument()
      expect(
        screen.queryByText('Drag and drop your design to upload')
      ).toBeNull()
    })

    it('takes a dropped image and lets it be replaced', async () => {
      const user = userEvent.setup()
      renderDialog()

      fireEvent.drop(dropZone(), {
        dataTransfer: {
          files: [new File(['a'], 'first.webp', { type: 'image/webp' })]
        }
      })
      expect(screen.getByText('first.webp')).toBeInTheDocument()

      await pick(user, new File(['b'], 'second.jpg', { type: 'image/jpeg' }))

      expect(screen.getByText('second.jpg')).toBeInTheDocument()
      expect(screen.queryByText('first.webp')).toBeNull()
    })

    it('keeps the image already chosen when the replacement is refused', async () => {
      const user = userEvent.setup()
      renderDialog()
      await pick(user, png())

      fireEvent.drop(screen.getByText('halving.png'), {
        dataTransfer: {
          files: [new File(['gif'], 'anim.gif', { type: 'image/gif' })]
        }
      })

      expect(screen.getByText('halving.png')).toBeInTheDocument()
    })
  })

  it('needs both a name and an image before it can upload', async () => {
    const user = userEvent.setup()
    renderDialog()

    expect(submit()).toBeDisabled()
    await user.type(nameField(), '   ')
    await pick(user, png())
    expect(submit()).toBeDisabled()
    await user.type(nameField(), 'Halving')

    expect(submit()).toBeEnabled()
  })

  it('uploads the image once, saves the design under its trimmed name and closes', async () => {
    const created = respond('post', DESIGNS, CREATED)
    const user = userEvent.setup()
    const { onCreated, onOpenChange } = renderDialog()
    const file = png()

    await user.type(nameField(), '  Halving  ')
    await pick(user, file)
    await user.click(submit())

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(blossom.upload).toHaveBeenCalledTimes(1)
    expect(blossom.upload).toHaveBeenCalledWith(file)
    expect(created.map(r => r.body)).toEqual([
      { description: 'Halving', imageUrl: BLOB_URL }
    ])
    expect(toast.success).toHaveBeenCalledWith('Design uploaded')
    expect(onCreated).toHaveBeenCalledTimes(1)
    // The form is emptied for the next design.
    expect(nameField()).toHaveValue('')
    expect(screen.queryByText('halving.png')).toBeNull()
  })

  it('shows the server error and keeps the form when the design cannot be saved', async () => {
    respondError('post', DESIGNS, 400, 'Image URL must be http(s)')
    const user = userEvent.setup()
    const { onCreated, onOpenChange } = renderDialog()

    await user.type(nameField(), 'Halving')
    await pick(user, png())
    await user.click(submit())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Image URL must be http(s)')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(nameField()).toHaveValue('Halving')
    expect(screen.getByText('halving.png')).toBeInTheDocument()
  })

  it('saves no design when the image upload fails', async () => {
    const created = respond('post', DESIGNS, CREATED)
    blossom.upload.mockRejectedValue(
      new Error('All Blossom servers failed: 413 too large')
    )
    const user = userEvent.setup()
    const { onCreated, onOpenChange } = renderDialog()

    await user.type(nameField(), 'Halving')
    await pick(user, png())
    await user.click(submit())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'All Blossom servers failed: 413 too large'
      )
    )
    await settle()
    expect(created).toHaveLength(0)
    expect(onCreated).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('stays quiet when the upload was aborted on purpose', async () => {
    const created = respond('post', DESIGNS, CREATED)
    blossom.upload.mockRejectedValue(new Error('Upload aborted'))
    const user = userEvent.setup()
    renderDialog()

    await user.type(nameField(), 'Halving')
    await pick(user, png())
    await user.click(submit())

    await waitFor(() => expect(blossom.upload).toHaveBeenCalledTimes(1))
    await settle()
    expect(toast.error).not.toHaveBeenCalled()
    expect(created).toHaveLength(0)
  })

  it('cannot be submitted twice while the design is being saved', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let requests = 0
    server.use(
      http.post(`*${DESIGNS}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json(CREATED)
      })
    )
    const user = userEvent.setup()
    const { onCreated } = renderDialog()

    await user.type(nameField(), 'Halving')
    await pick(user, png())
    await user.click(submit())

    const saving = await screen.findByRole('button', { name: 'Saving…' })
    expect(saving).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(nameField()).toBeDisabled()
    await user.click(saving)
    release()

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(requests).toBe(1)
    expect(blossom.upload).toHaveBeenCalledTimes(1)
  })

  it('shows upload progress and cannot be closed while the image is in flight', async () => {
    blossom.uploading = true
    blossom.progress = 40
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog()

    expect(
      screen.getByRole('button', { name: 'Uploading… 40%' })
    ).toBeDisabled()
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.keyboard('{Escape}')

    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('discards the draft when cancelled', async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog()

    await user.type(nameField(), 'Halving')
    await pick(user, png())
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(blossom.upload).not.toHaveBeenCalled()
    expect(nameField()).toHaveValue('')
    expect(screen.queryByText('halving.png')).toBeNull()
  })
})
