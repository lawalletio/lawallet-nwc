import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ProfileSignerMismatchError,
  ProfileUnreadableError,
  type NostrProfile
} from '@/lib/nostr/profile'

const mocks = vi.hoisted(() => ({
  back: vi.fn(),
  replace: vi.fn(),
  signer: { getPublicKey: vi.fn(), signEvent: vi.fn() } as object | null,
  requestSigner: vi.fn(),
  profile: null as object | null,
  profileLoading: false,
  retryLookup: undefined as (() => void) | undefined,
  updateProfile: vi.fn(),
  publishProfile: vi.fn(),
  upload: vi.fn(),
  uploading: false,
  progress: 0,
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: mocks.back, replace: mocks.replace })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    pubkey: 'b'.repeat(64),
    signer: mocks.signer,
    requestSigner: mocks.requestSigner
  })
}))

// Relays and Blossom servers are the network here: both stop at their module.
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({
    profile: mocks.profile,
    loading: mocks.profileLoading,
    retryLookup: mocks.retryLookup,
    updateProfile: mocks.updateProfile
  })
}))

vi.mock('@/lib/client/nostr-publish', () => ({
  publishProfile: mocks.publishProfile
}))

vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => ({
    upload: mocks.upload,
    progress: mocks.progress,
    uploading: mocks.uploading
  })
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { ProfileScreen } from '@/components/wallet/settings/profile-screen'

const ANA = {
  name: 'ana',
  displayName: 'Ana',
  about: 'Bitcoiner',
  picture: 'https://cdn.example/ana.png'
} as NostrProfile
const PUBLISHED = { ...ANA, displayName: 'Ana Maria' } as NostrProfile
const SIGNER = mocks.signer
const PUBKEY = 'b'.repeat(64)

const nameField = () => screen.getByLabelText('Name')
const aboutField = () => screen.getByLabelText('About')
const save = () => screen.getByRole('button', { name: 'Save profile' })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * The file input is hidden and reached through "Change photo": this opens the
 * picker the way the user does and hands back the input it opened.
 */
async function openPhotoPicker(user: ReturnType<typeof userEvent.setup>) {
  let picker: HTMLInputElement | undefined
  const click = vi
    .spyOn(HTMLInputElement.prototype, 'click')
    .mockImplementation(function (this: HTMLInputElement) {
      picker = this
    })
  await user.click(screen.getAllByRole('button', { name: 'Change photo' })[1])
  click.mockRestore()
  if (!picker) throw new Error('"Change photo" did not open a file picker')
  return picker
}

const photo = (name = 'me.png', type = 'image/png') =>
  new File(['pixels'], name, { type })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.signer = SIGNER
  mocks.profile = ANA
  mocks.profileLoading = false
  mocks.retryLookup = undefined
  mocks.uploading = false
  mocks.progress = 0
  mocks.publishProfile.mockResolvedValue(PUBLISHED)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ProfileScreen — what it shows', () => {
  it('shows no form while the profile is still loading', () => {
    mocks.profileLoading = true
    render(<ProfileScreen />)

    expect(screen.getByRole('heading', { name: 'Profile' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save profile' })).toBeNull()
  })

  it('fills the form from the published profile', () => {
    render(<ProfileScreen />)

    expect(nameField()).toHaveValue('Ana')
    expect(aboutField()).toHaveValue('Bitcoiner')
    expect(save()).toBeEnabled()
    // Someone with a name is editing, not setting up.
    expect(screen.queryByText('Set up your profile')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Skip for now' })).toBeNull()
  })

  it('falls back to the handle when there is no display name', () => {
    mocks.profile = { name: 'ana' }
    render(<ProfileScreen />)
    expect(nameField()).toHaveValue('ana')
  })

  it('greets a profile-less account with a setup prompt it can skip', async () => {
    mocks.profile = null
    render(<ProfileScreen />)

    expect(
      screen.getByRole('heading', { name: 'Set up your profile' })
    ).toBeInTheDocument()
    expect(nameField()).toHaveValue('')
    expect(save()).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }))

    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
    expect(mocks.publishProfile).not.toHaveBeenCalled()
  })

  it('does not overwrite what the user is typing when the profile reloads', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ProfileScreen />)

    await user.clear(nameField())
    await user.type(nameField(), 'Ana Maria')
    mocks.profile = { ...ANA, displayName: 'Changed elsewhere' }
    rerender(<ProfileScreen />)

    expect(nameField()).toHaveValue('Ana Maria')
  })

  it('fills in a profile that arrives late around what was already typed', async () => {
    mocks.profile = null
    const user = userEvent.setup()
    const { rerender } = render(<ProfileScreen />)

    await user.type(nameField(), 'Ana Maria')
    mocks.profile = ANA
    rerender(<ProfileScreen />)

    expect(nameField()).toHaveValue('Ana Maria')
    expect(aboutField()).toHaveValue('Bitcoiner')
  })

  it('goes back to the previous screen', async () => {
    render(<ProfileScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.back).toHaveBeenCalledTimes(1)
  })
})

describe('ProfileScreen — saving', () => {
  it('requires a name', async () => {
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.clear(nameField())
    expect(save()).toBeDisabled()

    await user.type(nameField(), '   ')
    expect(save()).toBeDisabled()
    expect(mocks.publishProfile).not.toHaveBeenCalled()
  })

  it('publishes the trimmed fields with the session signer and returns to settings', async () => {
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.clear(nameField())
    await user.type(nameField(), '  Ana Maria ')
    await user.clear(aboutField())
    await user.type(aboutField(), ' Runs a node ')
    await user.click(save())

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/settings')
    )
    expect(mocks.publishProfile).toHaveBeenCalledTimes(1)
    expect(mocks.publishProfile).toHaveBeenCalledWith(
      SIGNER,
      { pubkey: PUBKEY, filledWith: ANA, latest: ANA },
      {
        displayName: 'Ana Maria',
        name: 'Ana Maria',
        about: 'Runs a node',
        picture: 'https://cdn.example/ana.png'
      }
    )
    expect(mocks.requestSigner).not.toHaveBeenCalled()
    // The new profile shows at once, without waiting for a relay to echo it.
    expect(mocks.updateProfile).toHaveBeenCalledWith(PUBLISHED)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Profile saved')
  })

  it('leaves both names alone when only the bio was edited', async () => {
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.type(aboutField(), '!')
    await user.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    expect(mocks.publishProfile.mock.calls[0][2]).toEqual({
      about: 'Bitcoiner!',
      picture: 'https://cdn.example/ana.png'
    })
  })

  it.each([{ name: 'ana' }, { name: 'ana', displayName: ' Ana ' }])(
    'does not turn an untouched name into an edit: %o',
    async profile => {
      mocks.profile = profile
      const user = userEvent.setup()
      render(<ProfileScreen />)

      await user.type(aboutField(), 'Bitcoiner')
      await user.click(save())

      await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
      expect(mocks.publishProfile.mock.calls[0][2]).toEqual({
        about: 'Bitcoiner'
      })
    }
  )

  it('compares with the profile that filled the form, not with a later one', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ProfileScreen />)
    const later = { ...ANA, about: 'Changed elsewhere', displayName: 'Anita' }
    mocks.profile = later
    rerender(<ProfileScreen />)

    await user.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    const [, form, patch] = mocks.publishProfile.mock.calls[0]
    expect(form).toMatchObject({ filledWith: ANA, latest: later })
    expect(patch).not.toHaveProperty('displayName')
  })

  it('hands over how to look the profile up again when that failed', async () => {
    mocks.profile = null
    mocks.retryLookup = vi.fn()
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.type(nameField(), 'Ana')
    await user.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    expect(mocks.publishProfile.mock.calls[0][1]).toMatchObject({
      filledWith: null,
      retryLookup: mocks.retryLookup
    })
  })

  it('explains that the profile belongs to another key', async () => {
    mocks.publishProfile.mockRejectedValue(
      // Not the error's own text, which is only in English.
      Object.assign(new ProfileSignerMismatchError(), { message: 'raw' })
    )
    render(<ProfileScreen />)

    await userEvent.click(save())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'This profile belongs to another key. Sign in with that key to edit it.'
      )
    )
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('says nothing was changed and can try again when the profile cannot be read', async () => {
    mocks.publishProfile.mockRejectedValueOnce(new ProfileUnreadableError())
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.click(save())
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'We could not read your current profile, so nothing was changed. Try saving again.'
      )
    )
    expect(mocks.replace).not.toHaveBeenCalled()

    await user.click(save())
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/wallet/settings')
    )
  })

  it('opens the wallet after a first-time setup', async () => {
    mocks.profile = null
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.type(nameField(), 'Ana')
    await user.click(save())

    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/wallet'))
    expect(mocks.publishProfile).toHaveBeenCalledWith(
      SIGNER,
      { pubkey: PUBKEY, filledWith: null, latest: null },
      { displayName: 'Ana', name: 'Ana', about: '', picture: undefined }
    )
  })

  it('does not clear a field that is filled while the signer is unlocked', async () => {
    const unlock = deferred<object>()
    mocks.signer = null
    mocks.requestSigner.mockReturnValue(unlock.promise)
    mocks.profile = null
    const user = userEvent.setup()
    const { rerender } = render(<ProfileScreen />)
    await user.type(nameField(), 'Ana Maria')
    await user.click(save())
    mocks.profile = ANA
    rerender(<ProfileScreen />)

    unlock.resolve({})

    // The blank bio of this save belongs to a form that was not filled yet.
    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    const [, form, patch] = mocks.publishProfile.mock.calls[0]
    expect(patch).toMatchObject({ about: '' })
    expect(form).toMatchObject({ filledWith: null })
  })

  it('asks the user to unlock a signer when the session has none', async () => {
    const unlocked = { getPublicKey: vi.fn(), signEvent: vi.fn() }
    mocks.signer = null
    mocks.requestSigner.mockResolvedValue(unlocked)
    render(<ProfileScreen />)

    await userEvent.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    expect(mocks.publishProfile.mock.calls[0][0]).toBe(unlocked)
  })

  it('publishes nothing when the user declines to unlock a signer', async () => {
    mocks.signer = null
    mocks.requestSigner.mockRejectedValue(new Error('Signer unlock cancelled'))
    render(<ProfileScreen />)

    await userEvent.click(save())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Signer unlock cancelled')
    )
    expect(mocks.publishProfile).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(save()).toBeEnabled()
  })

  it('cannot be saved twice while it publishes', async () => {
    const publishing = deferred<NostrProfile>()
    mocks.publishProfile.mockReturnValue(publishing.promise)
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.click(save())

    const saving = screen.getByRole('button', { name: 'Saving…' })
    expect(saving).toBeDisabled()
    await user.click(saving)
    expect(mocks.publishProfile).toHaveBeenCalledTimes(1)

    publishing.resolve(PUBLISHED)
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled())
  })

  it('stays on the form with what was typed when no relay accepts the profile', async () => {
    mocks.publishProfile.mockRejectedValue(
      new Error('No relay accepted the event')
    )
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.clear(nameField())
    await user.type(nameField(), 'Ana Maria')
    await user.click(save())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'No relay accepted the event'
      )
    )
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.updateProfile).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(nameField()).toHaveValue('Ana Maria')
    expect(save()).toBeEnabled()
  })

  it('falls back to a generic message for a failure without one', async () => {
    mocks.publishProfile.mockRejectedValue('nope')
    render(<ProfileScreen />)

    await userEvent.click(save())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Could not save your profile'
      )
    )
  })
})

describe('ProfileScreen — the photo', () => {
  it('uploads the picked image and saves its public address as the picture', async () => {
    mocks.upload.mockResolvedValue({ url: 'https://blossom.example/new.png' })
    const user = userEvent.setup()
    render(<ProfileScreen />)
    const file = photo()

    await user.upload(await openPhotoPicker(user), file)
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith(file))
    await user.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    expect(mocks.publishProfile.mock.calls[0][2]).toMatchObject({
      picture: 'https://blossom.example/new.png'
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('refuses a file that is not an image, without uploading it', async () => {
    const user = userEvent.setup({ applyAccept: false })
    render(<ProfileScreen />)

    await user.upload(
      await openPhotoPicker(user),
      photo('notes.pdf', 'application/pdf')
    )

    expect(mocks.toastError).toHaveBeenCalledWith('Please pick an image file')
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it('keeps the previous picture when the upload fails', async () => {
    mocks.upload.mockRejectedValue(new Error('No Blossom servers configured.'))
    const user = userEvent.setup()
    render(<ProfileScreen />)

    await user.upload(await openPhotoPicker(user), photo())
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'No Blossom servers configured.'
      )
    )
    await user.click(save())

    await waitFor(() => expect(mocks.publishProfile).toHaveBeenCalled())
    expect(mocks.publishProfile.mock.calls[0][2]).toMatchObject({
      picture: 'https://cdn.example/ana.png'
    })
  })

  it('never saves the local preview of a photo that is still uploading', async () => {
    const uploading = deferred<{ url: string }>()
    mocks.upload.mockReturnValue(uploading.promise)
    const user = userEvent.setup()
    const { rerender } = render(<ProfileScreen />)

    await user.upload(await openPhotoPicker(user), photo())
    await waitFor(() => expect(mocks.upload).toHaveBeenCalled())
    mocks.uploading = true
    mocks.progress = 40
    rerender(<ProfileScreen />)

    expect(save()).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Uploading… 40%' })
    ).toBeDisabled()
    for (const button of screen.getAllByRole('button', {
      name: 'Change photo'
    })) {
      expect(button).toBeDisabled()
    }
    await user.click(save())
    expect(mocks.publishProfile).not.toHaveBeenCalled()

    uploading.resolve({ url: 'https://blossom.example/new.png' })
  })
})
