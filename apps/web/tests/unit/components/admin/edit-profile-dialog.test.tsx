import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NostrProfile } from '@/lib/nostr/profile'
import type { RetryProfileLookup } from '@/lib/client/nostr-profile'

const upload = vi.hoisted(() => vi.fn())
const auth = vi.hoisted(() => ({
  signer: {} as object | null,
  requestSigner: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => auth
}))
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => ({ upload, progress: 0, hasServers: true })
}))
vi.mock('@/lib/client/nostr-publish', () => ({
  fetchIdentityClaims: vi.fn(),
  publishProfile: vi.fn(),
  setNip05Claim: vi.fn()
}))
vi.mock('@/lib/client/nip05-claim-status', () => ({
  usePrimaryAddress: () => null,
  writeClaimStatus: vi.fn()
}))

// The cropper's chunk stays pending until the test lets it through.
const cropper = vi.hoisted(() => {
  let arrive = () => {}
  const arrived = new Promise<void>(resolve => {
    arrive = resolve
  })
  return { arrived, arrive }
})
vi.mock('@/components/admin/image-crop-dialog', async () => {
  await cropper.arrived
  return {
    ImageCropDialog: ({
      open,
      title,
      onCropped
    }: {
      open: boolean
      title: string
      onCropped: (blob: Blob) => void
    }) =>
      open ? (
        <>
          <div data-testid="cropper">{title}</div>
          <button onClick={() => onCropped(new Blob(['cropped']))}>Crop</button>
        </>
      ) : null
  }
})

import { EditProfileDialog } from '@/components/admin/edit-profile-dialog'
import { publishProfile } from '@/lib/client/nostr-publish'

it('shows a spinner while the image cropper downloads', async () => {
  render(
    <EditProfileDialog
      open
      onOpenChange={() => {}}
      profile={null}
      pubkey={'ab'.repeat(32)}
      onPublished={() => {}}
    />
  )

  const [, avatarInput] =
    document.querySelectorAll<HTMLInputElement>('input[type="file"]')
  await userEvent.upload(
    avatarInput,
    new File(['image'], 'me.png', { type: 'image/png' })
  )

  const loading = await screen.findByRole('status', {
    name: 'Loading image cropper'
  })
  expect(loading.querySelector('svg')).not.toBeNull()

  cropper.arrive()
  expect((await screen.findByTestId('cropper')).textContent).toBe('Crop avatar')
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
})

const PUBKEY = 'ab'.repeat(32)
const ANA = {
  pubkey: PUBKEY,
  npub: 'npub1x',
  name: 'ana',
  displayName: 'Ana',
  about: 'Bitcoiner',
  picture: 'https://cdn.example/ana.png',
  banner: 'https://cdn.example/cover.png',
  fetchedAt: 1
}

const retryLookup = vi.fn()

function dialog(
  profile: NostrProfile | null,
  retryLookup?: RetryProfileLookup
) {
  return (
    <EditProfileDialog
      open
      onOpenChange={() => {}}
      profile={profile}
      retryLookup={retryLookup}
      pubkey={PUBKEY}
      onPublished={() => {}}
    />
  )
}

/** Picks a file for the cover (0) or the avatar (1) and crops it. */
async function pickImage(input: number) {
  await userEvent.upload(
    document.querySelectorAll<HTMLInputElement>('input[type="file"]')[input],
    new File(['image'], 'me.png', { type: 'image/png' })
  )
  // The mocked cropper sits outside the dialog, which blocks the pointer.
  fireEvent.click(await screen.findByText('Crop'))
}

async function save() {
  await userEvent.click(screen.getByRole('button', { name: /save|publish/i }))
  await waitFor(() => expect(publishProfile).toHaveBeenCalled())
  return vi.mocked(publishProfile).mock.calls[0]
}

describe('saving', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    vi.mocked(publishProfile).mockReset().mockResolvedValue(ANA)
    upload.mockReset()
    auth.signer = {}
  })

  it('leaves both names alone when the display name was not edited', async () => {
    render(dialog(ANA))

    const [, form, patch] = await save()

    expect(form).toEqual({
      pubkey: PUBKEY,
      filledWith: ANA,
      latest: ANA
    })
    expect(patch).toEqual({
      about: ANA.about,
      picture: ANA.picture,
      banner: ANA.banner
    })
  })

  it('writes an edited display name to both names', async () => {
    render(dialog(ANA))

    await userEvent.type(screen.getByLabelText('Username'), ' Maria')

    expect((await save())[2]).toMatchObject({
      displayName: 'Ana Maria',
      name: 'Ana Maria'
    })
  })

  it('keeps what is being typed when the profile is refetched', async () => {
    const { rerender } = render(dialog(ANA))
    await userEvent.type(screen.getByLabelText('Username'), ' Maria')
    const later = { ...ANA, about: 'Changed elsewhere' }
    rerender(dialog(later))

    expect(screen.getByLabelText('Username')).toHaveValue('Ana Maria')
    // Compared with the copy that filled the form, so the bio is no edit.
    const [, form, patch] = await save()
    expect(form).toMatchObject({ filledWith: ANA, latest: later })
    expect(patch).toMatchObject({ about: 'Bitcoiner' })
  })

  it('fills in a profile that arrives after the dialog opened', async () => {
    const { rerender } = render(dialog(null, retryLookup))
    await userEvent.type(screen.getByLabelText('Username'), 'Ana Maria')
    rerender(dialog(ANA))

    const [, form, patch] = await save()

    expect(form).toMatchObject({ filledWith: ANA })
    expect(patch).toMatchObject({ name: 'Ana Maria', about: 'Bitcoiner' })
  })

  it('does not take a field changed elsewhere for an edit on a second save', async () => {
    const { rerender } = render(dialog(ANA))
    const published = { ...ANA, about: 'Changed elsewhere', createdAt: 5 }
    vi.mocked(publishProfile).mockResolvedValue(published)
    await save()
    rerender(dialog(published))
    vi.mocked(publishProfile).mockClear()

    const [, form] = await save()

    expect(form).toMatchObject({ filledWith: ANA, latest: published })
  })

  it('starts over when it is opened again', async () => {
    const { rerender } = render(dialog(ANA))
    await userEvent.type(screen.getByLabelText('Username'), ' Maria')
    rerender(
      <EditProfileDialog
        open={false}
        onOpenChange={() => {}}
        profile={ANA}
        pubkey={PUBKEY}
        onPublished={() => {}}
      />
    )
    rerender(dialog(ANA))

    expect(screen.getByLabelText('Username')).toHaveValue('Ana')
  })

  it('asks for a signer when the session has none', async () => {
    const unlocked = {}
    auth.signer = null
    auth.requestSigner.mockResolvedValue(unlocked)
    render(dialog(ANA))

    expect((await save())[0]).toBe(unlocked)
  })

  it('sends nothing it does not have for a profile with only a name', async () => {
    const { pubkey, npub, name, fetchedAt } = ANA
    render(dialog({ pubkey, npub, name, fetchedAt }))

    expect(screen.getByLabelText('Username')).toHaveValue('ana')
    expect((await save())[2]).toEqual({ about: '' })
  })

  it('publishes the uploaded image, not its preview', async () => {
    // The remote image loads at once.
    vi.stubGlobal(
      'Image',
      class extends window.Image {
        set src(_: string) {
          queueMicrotask(() => this.onload?.(new Event('load')))
        }
      }
    )
    upload.mockResolvedValue({ url: 'https://blossom.example/new.jpg' })
    render(dialog(ANA))

    await pickImage(1)

    await waitFor(() =>
      expect(screen.getByLabelText('Avatar URL')).toHaveValue(
        'https://blossom.example/new.jpg'
      )
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /save|publish/i })
      ).toBeEnabled()
    )
    expect((await save())[2]).toMatchObject({
      picture: 'https://blossom.example/new.jpg',
      banner: ANA.banner
    })
  })

  it('hands over how to look the profile up again when that failed', async () => {
    render(dialog(null, retryLookup))

    expect((await save())[1]).toMatchObject({ filledWith: null, retryLookup })
  })

  it('does not clear a field that is filled while the signer is unlocked', async () => {
    let unlock = (_: object) => {}
    auth.signer = null
    auth.requestSigner.mockReturnValue(
      new Promise(resolve => (unlock = resolve))
    )
    const { rerender } = render(dialog(null))
    await userEvent.type(screen.getByLabelText('Username'), 'Ana Maria')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    rerender(dialog(ANA))

    unlock({})

    await waitFor(() => expect(publishProfile).toHaveBeenCalled())
    const [, form, patch] = vi.mocked(publishProfile).mock.calls[0]
    expect(patch).toMatchObject({ about: '' })
    expect(form).toMatchObject({ filledWith: null })
  })

  it('takes one image at a time', async () => {
    let fail = (_: Error) => {}
    upload.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    render(dialog(ANA))
    const images = () => [
      screen.getByRole('button', { name: 'Change cover image' }),
      screen.getByRole('button', { name: 'Change avatar' })
    ]

    await pickImage(1)

    await waitFor(() => images().forEach(i => expect(i).toBeDisabled()))
    fail(new Error('The server refused the file'))
    await waitFor(() => images().forEach(i => expect(i).toBeEnabled()))
  })

  it.each([
    ['cover', 0],
    ['avatar', 1]
  ])('does not publish the preview of a failed %s upload', async (_, input) => {
    upload.mockRejectedValue(new Error('The server refused the file'))
    render(dialog(ANA))

    await pickImage(input)
    await waitFor(() => expect(upload).toHaveBeenCalled())
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /save|publish/i })
      ).toBeEnabled()
    )

    expect((await save())[2]).toMatchObject({
      picture: ANA.picture,
      banner: ANA.banner
    })
  })
})
