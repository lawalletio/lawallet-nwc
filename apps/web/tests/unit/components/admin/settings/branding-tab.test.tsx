import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { resetHarness, settle } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

// The Blossom upload (signer + XHR to media servers) has its own tests; here
// it is the boundary that hands back the hosted URL.
const blossom = vi.hoisted(() => ({
  upload: vi.fn(),
  uploading: false,
  progress: 0
}))
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => blossom
}))

import { BrandingTab } from '@/components/admin/settings/branding-tab'
import { ThemeProvider } from '@/lib/client/theme-context'
import { clearApiCache } from '@/lib/client/hooks/use-api'

type Patch = Record<string, string>

const HOSTED_LOGO = 'https://blossom.example.com/logo.png'

/**
 * Plays the settings API: GET answers what is stored, POST merges the patch
 * unless `refuse` names a reason; `hold` keeps a save in flight until released.
 */
function serveSettings(
  stored: Patch = {},
  options: { refuse?: string; hold?: boolean } = {}
) {
  const patches: Patch[] = []
  let release = () => {}
  server.use(
    http.get('*/api/settings', () => {
      answered = true
      return HttpResponse.json(stored)
    }),
    http.post('*/api/settings', async ({ request }) => {
      const patch = (await request.json()) as Patch
      patches.push(patch)
      if (options.hold) {
        await new Promise<void>(resolve => {
          release = resolve
        })
      }
      if (options.refuse) {
        return HttpResponse.json(
          { error: { message: options.refuse, code: 'VALIDATION_ERROR' } },
          { status: 400 }
        )
      }
      Object.assign(stored, patch)
      return HttpResponse.json({})
    })
  )
  return { patches, release: () => release() }
}

/** The settings were served since the last test began. */
let answered = false

async function mount(options: Parameters<typeof userEvent.setup>[0] = {}) {
  const user = userEvent.setup(options)
  render(
    <ThemeProvider>
      <BrandingTab />
    </ThemeProvider>
  )
  // The form hydrates from the first settings answer.
  await waitFor(() => expect(answered).toBe(true))
  await act(() => settle())
  return user
}

const colour = (name: string) => screen.getByRole('radio', { name })

const image = (name: string, type: string, bytes = 10) =>
  new File(['x'.repeat(bytes)], name, { type })

/** The input the nth "Change" button opens the system picker for. */
async function openPicker(
  user: ReturnType<typeof userEvent.setup>,
  slot: 'Logotype' | 'Isotypo'
) {
  let picker: HTMLInputElement | undefined
  const click = vi
    .spyOn(HTMLInputElement.prototype, 'click')
    .mockImplementation(function (this: HTMLInputElement) {
      picker = this
    })
  const buttons = screen.getAllByRole('button', { name: 'Change' })
  await user.click(buttons[slot === 'Logotype' ? 0 : 1])
  click.mockRestore()
  return picker!
}

beforeEach(() => {
  answered = false
  vi.clearAllMocks()
  window.localStorage.clear()
  clearApiCache()
  resetHarness()
  blossom.upload.mockReset()
  blossom.uploading = false
  blossom.progress = 0
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-preview')
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BrandingTab', () => {
  it('fills in the stored name, handles and marks', async () => {
    serveSettings({
      community_name: 'La Crypta',
      social_telegram: 'lacrypta',
      social_nostr: 'npub1lacrypta',
      social_email: 'hola@lacrypta.ar',
      logotype_url: HOSTED_LOGO,
      domain: 'lacrypta.ar'
    })
    await mount()

    expect(screen.getByLabelText('Community name')).toHaveValue('La Crypta')
    expect(screen.getByLabelText('Telegram')).toHaveValue('lacrypta')
    expect(screen.getByLabelText('Nostr')).toHaveValue('npub1lacrypta')
    expect(screen.getByLabelText('Email')).toHaveValue('hola@lacrypta.ar')
    expect(screen.getByRole('img', { name: 'Logotype' })).toHaveAttribute(
      'src',
      HOSTED_LOGO
    )
    expect(
      screen.getByRole('img', { name: 'Default LaWallet isotypo' })
    ).toBeInTheDocument()
    expect(screen.getByText('ana@lacrypta.ar')).toBeInTheDocument()
  })

  it('shows the LaWallet marks, with nothing to remove, when none were uploaded', async () => {
    serveSettings()
    await mount()

    expect(
      screen.getByRole('img', { name: 'Default LaWallet logotype' })
    ).toHaveAttribute('src', '/logos/lawallet.svg')
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.getByText('ana@lawallet.io')).toBeInTheDocument()
  })

  it('saves the community name the admin typed, trimmed', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText('Community name'), ' La Crypta ')
    await user.tab()

    await waitFor(() =>
      expect(patches).toEqual([{ community_name: 'La Crypta' }])
    )
  })

  it("shows the server's error when the name cannot be saved, and no saved mark", async () => {
    serveSettings({}, { refuse: 'Community name is too long' })
    const user = await mount()

    await user.type(screen.getByLabelText('Community name'), 'La Crypta')
    await user.tab()

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Community name is too long')
    )
    expect(screen.queryByLabelText('Saved')).toBeNull()
    expect(screen.getByLabelText('Community name')).toHaveValue('La Crypta')
  })

  it.each([
    ['WhatsApp', 'social_whatsapp', '+54 11 5555 0000'],
    ['Telegram', 'social_telegram', 'lacrypta'],
    ['Discord', 'social_discord', 'abc123'],
    ['X/Twitter', 'social_twitter', 'lacryptaok'],
    ['Website', 'social_website', 'lacrypta.ar'],
    ['Nostr', 'social_nostr', 'npub1lacrypta'],
    ['Email', 'social_email', 'hola@lacrypta.ar']
  ])('saves the %s handle under %s', async (label, key, value) => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText(label), value)
    await user.tab()

    await waitFor(() => expect(patches).toEqual([{ [key]: value }]))
  })

  // Correct behaviour: "Leave a field empty to hide it" — emptying a stored
  // handle saves ''. Today the cleared value is never sent (see the
  // auto-save-controls test), so the link stays published.
  it.fails(
    'hides a social link by saving an empty handle when the stored one is cleared',
    async () => {
      const { patches } = serveSettings({ social_telegram: 'lacrypta' })
      const user = await mount()
      expect(screen.getByLabelText('Telegram')).toHaveValue('lacrypta')

      await user.clear(screen.getByLabelText('Telegram'))
      await user.tab()
      await settle(100)

      expect(patches).toEqual([{ social_telegram: '' }])
    }
  )

  it('saves the brand colour the admin picked and selects it', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    expect(colour('Lightning')).toBeChecked()

    await user.click(colour('Orange'))

    await waitFor(() => expect(patches).toEqual([{ brand_theme: '#f97316' }]))
    await waitFor(() => expect(colour('Orange')).toBeEnabled())
    expect(colour('Orange')).toBeChecked()
    expect(colour('Lightning')).not.toBeChecked()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("goes back to the previous colour and shows the server's error when the save is refused", async () => {
    serveSettings({}, { refuse: 'Unknown theme colour' })
    const user = await mount()

    await user.click(colour('Orange'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Unknown theme colour')
    )
    expect(colour('Lightning')).toBeChecked()
    expect(colour('Orange')).not.toBeChecked()
  })

  it('locks the colour choices while a colour is being saved', async () => {
    const { patches, release } = serveSettings({}, { hold: true })
    const user = await mount()

    await user.click(colour('Orange'))
    await waitFor(() => expect(patches).toHaveLength(1))

    expect(colour('Pink')).toBeDisabled()
    await user.click(colour('Pink'))
    expect(patches).toHaveLength(1)

    release()
    await waitFor(() => expect(colour('Pink')).toBeEnabled())
  })

  // Correct behaviour: the pick previews at once ("optimistically apply for
  // instant preview"). Today ThemeProvider re-applies the stored colour until
  // the save has landed, so the page flips back to the old colour meanwhile.
  it.fails(
    'keeps the picked colour applied while its save is in flight when a colour was already stored',
    async () => {
      const { patches, release } = serveSettings(
        { brand_theme: '#ec4899' },
        { hold: true }
      )
      const user = await mount()
      await waitFor(() => expect(colour('Pink')).toBeChecked())

      await user.click(colour('Orange'))
      await waitFor(() => expect(patches).toHaveLength(1))

      try {
        expect(colour('Orange')).toBeChecked()
      } finally {
        release()
        await waitFor(() => expect(colour('Orange')).toBeEnabled())
      }
    }
  )

  it('ends on the picked colour once the save has landed, when a colour was already stored', async () => {
    const { patches } = serveSettings({ brand_theme: '#ec4899' })
    const user = await mount()
    await waitFor(() => expect(colour('Pink')).toBeChecked())

    await user.click(colour('Orange'))

    await waitFor(() => expect(patches).toEqual([{ brand_theme: '#f97316' }]))
    await waitFor(() => expect(colour('Orange')).toBeChecked())
    expect(colour('Pink')).not.toBeChecked()
  })

  it('falls back to the LaWallet logotype when the stored one fails to load', async () => {
    serveSettings({ logotype_url: 'https://gone.example.com/logo.png' })
    await mount()

    fireEvent.error(screen.getByRole('img', { name: 'Logotype' }))

    expect(
      screen.getByRole('img', { name: 'Default LaWallet logotype' })
    ).toHaveAttribute('src', '/logos/lawallet.svg')
  })

  it('saves the rounding the admin picked and selects it', async () => {
    const { patches } = serveSettings()
    const user = await mount()
    expect(screen.getByRole('radio', { name: 'Full' })).toBeChecked()

    await user.click(screen.getByRole('radio', { name: 'Small' }))

    await waitFor(() => expect(patches).toEqual([{ brand_rounding: 'Small' }]))
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: 'Small' })).toBeEnabled()
    )
    expect(screen.getByRole('radio', { name: 'Small' })).toBeChecked()
  })

  it("goes back to the previous rounding and shows the server's error when the save is refused", async () => {
    serveSettings({}, { refuse: 'Setting refused' })
    const user = await mount()

    await user.click(screen.getByRole('radio', { name: 'None' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
    expect(screen.getByRole('radio', { name: 'Full' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'None' })).not.toBeChecked()
  })

  it('uploads the picked logotype and saves the hosted URL it was given', async () => {
    const { patches } = serveSettings()
    blossom.upload.mockResolvedValue({ url: HOSTED_LOGO })
    const user = await mount()
    const file = image('logo.png', 'image/png')

    await user.upload(await openPicker(user, 'Logotype'), file)

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Logotype updated')
    )
    expect(blossom.upload).toHaveBeenCalledWith(file)
    expect(patches).toEqual([{ logotype_url: HOSTED_LOGO }])
    expect(screen.getByRole('img', { name: 'Logotype' })).toHaveAttribute(
      'src',
      HOSTED_LOGO
    )
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
  })

  it('uploads the picked isotypo and saves it under its own setting', async () => {
    const { patches } = serveSettings()
    blossom.upload.mockResolvedValue({
      url: 'https://blossom.example.com/iso.svg'
    })
    const user = await mount()

    await user.upload(
      await openPicker(user, 'Isotypo'),
      image('iso.svg', 'image/svg+xml')
    )

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Isotypo updated')
    )
    expect(patches).toEqual([
      { isotypo_url: 'https://blossom.example.com/iso.svg' }
    ])
  })

  it('refuses a file that is not an image, with the reason, without uploading', async () => {
    const { patches } = serveSettings()
    const user = await mount({ applyAccept: false })

    await user.upload(
      await openPicker(user, 'Logotype'),
      image('logo.pdf', 'application/pdf')
    )

    expect(toast.error).toHaveBeenCalledWith(
      'Only JPG, PNG, WebP or SVG files are accepted.'
    )
    expect(blossom.upload).not.toHaveBeenCalled()
    expect(patches).toHaveLength(0)
  })

  it('refuses an image over 2 MB, with the reason, without uploading', async () => {
    const { patches } = serveSettings()
    const user = await mount()

    await user.upload(
      await openPicker(user, 'Isotypo'),
      image('huge.png', 'image/png', 2 * 1024 * 1024 + 1)
    )

    expect(toast.error).toHaveBeenCalledWith('File must be smaller than 2MB.')
    expect(blossom.upload).not.toHaveBeenCalled()
    expect(patches).toHaveLength(0)
  })

  it('keeps the previous logotype, saves nothing and shows why when the upload fails', async () => {
    const { patches } = serveSettings({ logotype_url: HOSTED_LOGO })
    blossom.upload.mockRejectedValue(
      new Error(
        'No Blossom servers configured. Add one in Infrastructure settings.'
      )
    )
    const user = await mount()

    await user.upload(
      await openPicker(user, 'Logotype'),
      image('logo.png', 'image/png')
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'No Blossom servers configured. Add one in Infrastructure settings.'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(patches).toHaveLength(0)
    expect(screen.getByRole('img', { name: 'Logotype' })).toHaveAttribute(
      'src',
      HOSTED_LOGO
    )
  })

  it("does not report the logotype as updated when the hosted URL cannot be saved, and shows the server's error", async () => {
    serveSettings({}, { refuse: 'logotype_url must be an http(s) URL' })
    blossom.upload.mockResolvedValue({ url: HOSTED_LOGO })
    const user = await mount()

    await user.upload(
      await openPicker(user, 'Logotype'),
      image('logo.png', 'image/png')
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'logotype_url must be an http(s) URL'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(
      screen.getByRole('img', { name: 'Default LaWallet logotype' })
    ).toBeInTheDocument()
  })

  it('says nothing when an upload is aborted by a newer one', async () => {
    serveSettings()
    blossom.upload.mockRejectedValue(new Error('Upload aborted'))
    const user = await mount()

    await user.upload(
      await openPicker(user, 'Isotypo'),
      image('iso.png', 'image/png')
    )

    await waitFor(() => expect(blossom.upload).toHaveBeenCalled())
    await settle()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows upload progress and takes no second file or removal while one is uploading', async () => {
    serveSettings({ logotype_url: HOSTED_LOGO })
    blossom.uploading = true
    blossom.progress = 40
    await mount()

    const uploading = screen.getAllByRole('button', { name: 'Uploading… 40%' })
    expect(uploading).toHaveLength(2)
    for (const button of uploading) expect(button).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('removes the logotype by saving an empty URL and falls back to the LaWallet mark', async () => {
    const { patches } = serveSettings({ logotype_url: HOSTED_LOGO })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Logotype removed')
    )
    expect(patches).toEqual([{ logotype_url: '' }])
    expect(
      screen.getByRole('img', { name: 'Default LaWallet logotype' })
    ).toBeInTheDocument()
  })

  it("keeps the logotype and shows the server's error when the removal is refused", async () => {
    serveSettings({ logotype_url: HOSTED_LOGO }, { refuse: 'Read-only mode' })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Read-only mode')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('img', { name: 'Logotype' })).toHaveAttribute(
      'src',
      HOSTED_LOGO
    )
  })

  it('removes the isotypo by saving an empty URL', async () => {
    const { patches } = serveSettings({
      isotypo_url: 'https://blossom.example.com/iso.png'
    })
    const user = await mount()
    expect(screen.getByRole('img', { name: 'Isotypo' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Isotypo removed')
    )
    expect(patches).toEqual([{ isotypo_url: '' }])
  })

  it("keeps the isotypo and shows the server's error when the removal is refused", async () => {
    serveSettings(
      { isotypo_url: 'https://blossom.example.com/iso.png' },
      { refuse: 'Read-only mode' }
    )
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Read-only mode')
    )
    expect(screen.getByRole('img', { name: 'Isotypo' })).toBeInTheDocument()
  })
})
