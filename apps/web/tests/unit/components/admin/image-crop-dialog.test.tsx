import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ImageCropDialog,
  type ImageCropDialogProps
} from '@/components/admin/image-crop-dialog'

// happy-dom lays nothing out and has no 2D canvas, so the test supplies the
// two things a browser would: the size the image is displayed at, and a
// canvas that records what was drawn and encodes on demand.
const DISPLAYED = { width: 400, height: 200 }
const NATURAL = { width: 800, height: 400 }

const drawImage = vi.fn()
const originalToBlob = HTMLCanvasElement.prototype.toBlob
let encode: (callback: BlobCallback, type?: string) => void

function renderDialog(
  overrides: Partial<
    Omit<ImageCropDialogProps, 'onOpenChange' | 'onCropped'>
  > = {}
) {
  const callbacks = { onOpenChange: vi.fn(), onCropped: vi.fn() }
  render(
    <ImageCropDialog
      open
      image="blob:avatar"
      aspect={1}
      outputWidth={256}
      outputHeight={256}
      kind="avatar"
      {...overrides}
      {...callbacks}
    />
  )
  return callbacks
}

/** The browser finishes decoding the source image. */
function loadImage() {
  const img = screen.getByAltText('') as HTMLImageElement
  Object.defineProperties(img, {
    naturalWidth: { value: NATURAL.width },
    naturalHeight: { value: NATURAL.height },
    width: { value: DISPLAYED.width },
    height: { value: DISPLAYED.height }
  })
  fireEvent.load(img)
  return img
}

const useImage = () => screen.getByRole('button', { name: 'Use image' })

beforeEach(() => {
  drawImage.mockReset()
  encode = (callback, type) => callback(new Blob(['jpeg-bytes'], { type }))
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: DISPLAYED.width,
    bottom: DISPLAYED.height,
    ...DISPLAYED,
    toJSON: () => ({})
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    clearRect: vi.fn()
  } as unknown as CanvasRenderingContext2D)
  HTMLCanvasElement.prototype.toBlob = function (callback, type) {
    encode(callback, type)
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  HTMLCanvasElement.prototype.toBlob = originalToBlob
})

describe('ImageCropDialog', () => {
  it('tells the user the size the image will be saved at', () => {
    renderDialog({ outputWidth: 1500, outputHeight: 500, kind: 'banner' })

    expect(
      screen.getByRole('heading', { name: 'Crop image' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/It will be saved at 1500×500\./)
    ).toBeInTheDocument()
  })

  it('uses the caller’s title and description when given', () => {
    renderDialog({ title: 'Crop avatar', description: 'Pick your best side.' })

    expect(
      screen.getByRole('heading', { name: 'Crop avatar' })
    ).toBeInTheDocument()
    expect(screen.getByText('Pick your best side.')).toBeInTheDocument()
    expect(screen.queryByText(/It will be saved at/)).toBeNull()
  })

  it('has nothing to use until the image has loaded', async () => {
    const user = userEvent.setup()
    const { onCropped } = renderDialog()

    expect(useImage()).toBeDisabled()
    await user.click(useImage())

    expect(onCropped).not.toHaveBeenCalled()
  })

  it('has nothing to crop when no image was provided', () => {
    renderDialog({ image: null })

    expect(screen.queryByAltText('')).toBeNull()
    expect(screen.queryByText('Preview')).toBeNull()
    expect(useImage()).toBeDisabled()
  })

  it('emits a centred, aspect-locked crop as a JPEG at the output size and closes', async () => {
    const user = userEvent.setup()
    const { onCropped, onOpenChange } = renderDialog()
    const img = loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())
    drawImage.mockClear()

    await user.click(useImage())

    await waitFor(() => expect(onCropped).toHaveBeenCalledTimes(1))
    const blob = onCropped.mock.calls[0][0] as Blob
    expect(blob.type).toBe('image/jpeg')
    // A square from the middle of the 800×400 source, in source pixels,
    // scaled onto the whole 256×256 output.
    expect(drawImage).toHaveBeenCalledWith(
      img,
      200,
      0,
      400,
      400,
      0,
      0,
      256,
      256
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps a banner crop at the banner ratio', async () => {
    const user = userEvent.setup()
    const { onCropped } = renderDialog({
      kind: 'banner',
      aspect: 2,
      outputWidth: 1500,
      outputHeight: 750
    })
    const img = loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())
    drawImage.mockClear()

    await user.click(useImage())

    await waitFor(() => expect(onCropped).toHaveBeenCalledTimes(1))
    // 90% of the width at 2:1, centred.
    expect(drawImage).toHaveBeenCalledWith(
      img,
      40,
      20,
      720,
      360,
      0,
      0,
      1500,
      750
    )
  })

  it('emits nothing and stays open when the image cannot be encoded', async () => {
    encode = callback => callback(null)
    const user = userEvent.setup()
    const { onCropped, onOpenChange } = renderDialog()
    loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())

    await user.click(useImage())

    // The button comes back so the user can try again.
    await waitFor(() => expect(useImage()).toBeEnabled())
    expect(onCropped).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('emits nothing when the browser has no 2D canvas', async () => {
    const user = userEvent.setup()
    const { onCropped, onOpenChange } = renderDialog()
    loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null)

    await user.click(useImage())

    await waitFor(() => expect(useImage()).toBeEnabled())
    expect(onCropped).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('cannot be confirmed or cancelled twice while the image is encoding', async () => {
    let finish!: () => void
    encode = (callback, type) => {
      finish = () => callback(new Blob(['jpeg-bytes'], { type }))
    }
    const user = userEvent.setup()
    const { onCropped } = renderDialog()
    loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())

    await user.click(useImage())

    const saving = await screen.findByRole('button', { name: 'Saving…' })
    expect(saving).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.click(saving)
    finish()

    await waitFor(() => expect(onCropped).toHaveBeenCalledTimes(1))
  })

  it('closes without emitting anything on Cancel', async () => {
    const user = userEvent.setup()
    const { onCropped, onOpenChange } = renderDialog()
    loadImage()
    await waitFor(() => expect(useImage()).toBeEnabled())

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onCropped).not.toHaveBeenCalled()
  })
})
