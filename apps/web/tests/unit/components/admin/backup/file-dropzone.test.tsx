import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { FileDropzone } from '@/components/admin/backup/file-dropzone'

const file = (name: string, type = '', bytes = 9) =>
  new File(['x'.repeat(bytes)], name, { type })

const zone = () => screen.getByText('Drag & drop your backup here')

function drop(dropped: File | undefined) {
  fireEvent.drop(zone(), {
    dataTransfer: { files: dropped ? [dropped] : [] }
  })
}

/** The input the "Choose file" button opens the system picker for. */
async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  let picker: HTMLInputElement | undefined
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
    this: HTMLInputElement
  ) {
    picker = this
  })
  await user.click(screen.getByRole('button', { name: 'Choose file' }))
  return picker!
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('FileDropzone', () => {
  it.each([
    ['community.zip', 'application/zip'],
    ['community.zip.enc', ''],
    ['COMMUNITY.ZIP', ''],
    ['export', 'application/zip']
  ])('accepts the dropped archive "%s"', (name, type) => {
    const onFile = vi.fn()
    render(<FileDropzone file={null} onFile={onFile} />)
    const archive = file(name, type)

    drop(archive)

    expect(onFile).toHaveBeenCalledWith(archive)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('refuses a file that is not a backup archive and says why', () => {
    const onFile = vi.fn()
    render(<FileDropzone file={null} onFile={onFile} />)

    drop(file('users.csv', 'text/csv'))

    expect(onFile).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      'Only .zip backup archives are accepted.'
    )
  })

  it('ignores a drop that carries no file', () => {
    const onFile = vi.fn()
    render(<FileDropzone file={null} onFile={onFile} />)

    drop(undefined)

    expect(onFile).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('takes the archive picked through the file chooser', async () => {
    const user = userEvent.setup()
    const onFile = vi.fn()
    render(<FileDropzone file={null} onFile={onFile} />)
    const archive = file('community.zip', 'application/zip')

    const picker = await openPicker(user)
    expect(picker).toHaveAttribute('accept', '.zip,.enc,application/zip')
    await user.upload(picker, archive)

    expect(onFile).toHaveBeenCalledWith(archive)
  })

  it('takes no file by drop or by picker while disabled', () => {
    const onFile = vi.fn()
    render(<FileDropzone file={null} onFile={onFile} disabled />)

    fireEvent.dragOver(zone())
    drop(file('community.zip', 'application/zip'))

    expect(onFile).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeDisabled()
  })

  it.each([
    [512, '512 B'],
    [2048, '2.0 KB'],
    [3 * 1024 * 1024, '3.0 MB']
  ])(
    'shows the chosen archive with its size (%i bytes as %s)',
    (bytes, shown) => {
      render(
        <FileDropzone
          file={file('community.zip', 'application/zip', bytes)}
          onFile={vi.fn()}
        />
      )

      expect(screen.getByText('community.zip')).toBeInTheDocument()
      expect(screen.getByText(shown)).toBeInTheDocument()
      expect(screen.queryByText('Drag & drop your backup here')).toBeNull()
    }
  )

  it('clears the chosen archive when it is removed', async () => {
    const onFile = vi.fn()
    render(
      <FileDropzone
        file={file('community.zip', 'application/zip')}
        onFile={onFile}
      />
    )

    await userEvent.click(screen.getByRole('button', { name: 'Remove file' }))

    expect(onFile).toHaveBeenCalledWith(null)
  })

  it('keeps the chosen archive in place while disabled', () => {
    render(
      <FileDropzone
        file={file('community.zip', 'application/zip')}
        onFile={vi.fn()}
        disabled
      />
    )

    expect(screen.getByRole('button', { name: 'Remove file' })).toBeDisabled()
  })
})
