import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('next/image', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => (
    <img src={src} alt={alt} />
  )
}))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

// The Blossom upload (signing + XHR) has its own tests: the page only needs
// its answer.
const blossom = vi.hoisted(() => ({
  upload: vi.fn(),
  uploading: false,
  progress: 0
}))
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => blossom
}))

import CommunityAboutPage from '@/app/admin/community/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

const SETTINGS = '/api/settings'
const UPLOADED = 'https://blossom.example/abc123.png'

const png = (name = 'logo.png', size = 10) =>
  new File([new Uint8Array(size)], name, { type: 'image/png' })

async function showCommunity(settings: Record<string, unknown> = {}) {
  respond('get', SETTINGS, {
    community_name: 'La Crypta',
    domain: 'lacrypta.ar',
    ...settings
  })
  render(<CommunityAboutPage />)
  await screen.findByRole('heading', { name: 'La Crypta' })
}

/** The hidden file input sits right before the button that opens it. */
const fileInputOf = (buttonName: string) =>
  screen.getByRole('button', { name: buttonName })
    .previousElementSibling as HTMLInputElement

/** Decorative, so it has no accessible name. */
const cover = () => document.querySelector('img[alt=""]:not([src^="/logos/"])')

const avatar = () => screen.getByRole('img', { name: 'La Crypta isotypo' })

beforeEach(() => {
  clearApiCache()
  resetPage()
  toast.success.mockReset()
  toast.error.mockReset()
  blossom.upload.mockReset()
  blossom.upload.mockResolvedValue({ url: UPLOADED })
  blossom.uploading = false
  blossom.progress = 0
})

describe('/admin/community', () => {
  describe('about the community', () => {
    it('shows the name and the domain its addresses live on', async () => {
      await showCommunity()

      expect(screen.getByText('@lacrypta.ar')).toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'La Crypta' })).toHaveAttribute(
        'src',
        '/logos/lawallet.svg'
      )
    })

    it('calls it an unnamed community when no name was ever set', async () => {
      respond('get', SETTINGS, { domain: 'lacrypta.ar' })
      render(<CommunityAboutPage />)

      expect(
        await screen.findByRole('heading', { name: 'Unnamed community' })
      ).toBeInTheDocument()
      expect(
        screen.getByRole('img', { name: 'Community logotype' })
      ).toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'Isotypo' })).toBeInTheDocument()
    })

    it('shows an error with a retry when the settings fail to load, not an unnamed community', async () => {
      respondError('get', SETTINGS, 500, 'database unavailable')
      render(<CommunityAboutPage />)

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.queryByText('Unnamed community')).toBeNull()
      expect(screen.queryByText(/No contact links configured/)).toBeNull()

      respond('get', SETTINGS, { community_name: 'La Crypta' })
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(
        await screen.findByRole('heading', { name: 'La Crypta' })
      ).toBeInTheDocument()
    })

    it('points to Branding settings when no contact link is configured', async () => {
      await showCommunity()

      expect(
        screen.getByText(/No contact links configured/)
      ).toBeInTheDocument()
      expect(
        screen.getByRole('link', { name: 'Settings → Branding' })
      ).toHaveAttribute('href', '/admin/settings')
    })

    it('turns each stored handle into a link that opens the right app', async () => {
      await showCommunity({
        social_website: 'lacrypta.ar',
        social_twitter: '@lacryptaok',
        social_telegram: '@lacrypta',
        social_whatsapp: '+54 9 11 5555-0000',
        social_discord: 'abcDEF',
        social_nostr: 'npub1community',
        social_email: 'hola@lacrypta.ar'
      })

      const href = (name: RegExp) =>
        screen.getByRole('link', { name }).getAttribute('href')
      expect(href(/^Website/)).toBe('https://lacrypta.ar')
      expect(href(/^Twitter \/ X/)).toBe('https://x.com/lacryptaok')
      expect(href(/^Telegram/)).toBe('https://t.me/lacrypta')
      expect(href(/^WhatsApp/)).toBe('https://wa.me/5491155550000')
      expect(href(/^Discord/)).toBe('https://discord.gg/abcDEF')
      expect(href(/^Nostr/)).toBe('nostr:npub1community')
      expect(href(/^Email/)).toBe('mailto:hola@lacrypta.ar')
      // Web links leave the dashboard; app links stay in place.
      expect(screen.getByRole('link', { name: /^Website/ })).toHaveAttribute(
        'target',
        '_blank'
      )
      expect(screen.getByRole('link', { name: /^Email/ })).not.toHaveAttribute(
        'target'
      )
      expect(screen.getByRole('link', { name: /^Nostr/ })).not.toHaveAttribute(
        'target'
      )
      expect(screen.queryByText(/No contact links configured/)).toBeNull()
    })

    it('keeps a full URL or mailto as it was stored', async () => {
      await showCommunity({
        social_website: 'http://plain.example',
        social_twitter: 'https://twitter.com/lacryptaok',
        social_telegram: 'https://t.me/joinchat/xyz',
        social_whatsapp: 'https://chat.whatsapp.com/xyz',
        social_discord: 'https://discord.com/invite/xyz',
        social_nostr: 'https://njump.me/npub1community',
        social_email: 'mailto:hola@lacrypta.ar'
      })

      const hrefs = screen
        .getAllByRole('link')
        .map(link => link.getAttribute('href'))
      expect(hrefs).toEqual(
        expect.arrayContaining([
          'http://plain.example',
          'https://twitter.com/lacryptaok',
          'https://t.me/joinchat/xyz',
          'https://chat.whatsapp.com/xyz',
          'https://discord.com/invite/xyz',
          'https://njump.me/npub1community',
          'mailto:hola@lacrypta.ar'
        ])
      )
    })
  })

  it('treats a blank entry as one that was never set', async () => {
    respond('get', SETTINGS, {
      community_name: '  ',
      domain: 'lacrypta.ar',
      social_website: '  ',
      community_cover_url: '  '
    })
    render(<CommunityAboutPage />)
    await screen.findByText('@lacrypta.ar')

    expect(
      screen.getByRole('heading', { name: 'Unnamed community' })
    ).toBeInTheDocument()
    expect(screen.getByText(/No contact links configured/)).toBeInTheDocument()
    expect(cover()).toBeNull()
  })

  describe('a role without settings:write', () => {
    it('sees the page but cannot change the avatar or the cover', async () => {
      signInAs(Role.OPERATOR)
      await showCommunity({ social_website: 'lacrypta.ar' })

      expect(screen.getByRole('link', { name: /^Website/ })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Cover' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Change avatar' })).toBeNull()
    })
  })

  describe('changing the avatar', () => {
    it('uploads the picked image and saves its address as the community isotypo', async () => {
      await showCommunity()
      const saves = respond('post', SETTINGS, { ok: true })
      const user = userEvent.setup()
      const file = png()

      await user.upload(fileInputOf('Change avatar'), file)

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Avatar updated')
      )
      expect(blossom.upload).toHaveBeenCalledExactlyOnceWith(file)
      expect(saves.map(r => r.body)).toEqual([{ isotypo_url: UPLOADED }])
      expect(avatar()).toHaveAttribute('src', UPLOADED)
    })

    it('refuses a file type it does not accept before uploading anything', async () => {
      await showCommunity()
      const saves = respond('post', SETTINGS, { ok: true })
      const user = userEvent.setup({ applyAccept: false })

      await user.upload(
        fileInputOf('Change avatar'),
        new File(['x'], 'anim.gif', { type: 'image/gif' })
      )

      expect(toast.error).toHaveBeenCalledWith(
        'Only JPG, PNG, WebP or SVG files are accepted.'
      )
      await settle()
      expect(blossom.upload).not.toHaveBeenCalled()
      expect(saves).toHaveLength(0)
    })

    it('refuses an image over 2 MB before uploading anything', async () => {
      await showCommunity()
      const user = userEvent.setup()

      await user.upload(
        fileInputOf('Change avatar'),
        png('huge.png', 2 * 1024 * 1024 + 1)
      )

      expect(toast.error).toHaveBeenCalledWith('File must be smaller than 2MB.')
      expect(blossom.upload).not.toHaveBeenCalled()
    })

    it('shows why the upload failed, saves nothing and puts the old avatar back', async () => {
      await showCommunity()
      const saves = respond('post', SETTINGS, { ok: true })
      blossom.upload.mockRejectedValue(
        new Error('All Blossom servers failed: 413')
      )
      const user = userEvent.setup()

      await user.upload(fileInputOf('Change avatar'), png())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'All Blossom servers failed: 413'
        )
      )
      await settle()
      expect(saves).toHaveLength(0)
      expect(toast.success).not.toHaveBeenCalled()
      expect(avatar()).toHaveAttribute('src', '/logos/lawallet-isotypo.svg')
    })

    it("shows the server's message when the setting is refused and puts the old avatar back", async () => {
      await showCommunity()
      respondError('post', SETTINGS, 403, 'Not allowed to change branding')
      const user = userEvent.setup()

      await user.upload(fileInputOf('Change avatar'), png())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Not allowed to change branding'
        )
      )
      expect(toast.success).not.toHaveBeenCalled()
      expect(avatar()).toHaveAttribute('src', '/logos/lawallet-isotypo.svg')
    })

    it('stays quiet when the upload was cancelled', async () => {
      await showCommunity()
      blossom.upload.mockRejectedValue(new Error('Upload aborted'))
      const user = userEvent.setup()

      await user.upload(fileInputOf('Change avatar'), png())

      await waitFor(() => expect(blossom.upload).toHaveBeenCalled())
      await settle()
      expect(toast.error).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  describe('changing the cover', () => {
    it('uploads the picked image and saves its address as the community cover', async () => {
      await showCommunity()
      const saves = respond('post', SETTINGS, { ok: true })
      const user = userEvent.setup()
      const file = png('cover.png')

      await user.upload(fileInputOf('Cover'), file)

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Cover updated')
      )
      expect(blossom.upload).toHaveBeenCalledExactlyOnceWith(file)
      expect(saves.map(r => r.body)).toEqual([
        { community_cover_url: UPLOADED }
      ])
      expect(cover()).toHaveAttribute('src', UPLOADED)
    })

    it('refuses an unsupported file before uploading anything', async () => {
      await showCommunity()
      const user = userEvent.setup({ applyAccept: false })

      await user.upload(
        fileInputOf('Cover'),
        new File(['x'], 'cover.pdf', { type: 'application/pdf' })
      )

      expect(toast.error).toHaveBeenCalledWith(
        'Only JPG, PNG, WebP or SVG files are accepted.'
      )
      expect(blossom.upload).not.toHaveBeenCalled()
    })

    it('shows why the upload failed, saves nothing and keeps the old cover', async () => {
      const stored = 'https://blossom.example/old-cover.png'
      await showCommunity({ community_cover_url: stored })
      const saves = respond('post', SETTINGS, { ok: true })
      blossom.upload.mockRejectedValue('relay exploded')
      const user = userEvent.setup()

      await user.upload(fileInputOf('Cover'), png())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Upload failed')
      )
      await settle()
      expect(saves).toHaveLength(0)
      expect(cover()).toHaveAttribute('src', stored)
    })

    it('stays quiet when the upload was cancelled', async () => {
      await showCommunity()
      blossom.upload.mockRejectedValue(new Error('Upload aborted'))
      const user = userEvent.setup()

      await user.upload(fileInputOf('Cover'), png())

      await waitFor(() => expect(blossom.upload).toHaveBeenCalled())
      await settle()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('shows the progress and blocks a second upload while one is running', async () => {
      blossom.uploading = true
      blossom.progress = 40
      await showCommunity()
      const user = userEvent.setup()

      const button = screen.getByRole('button', { name: '40%' })
      expect(button).toBeDisabled()
      expect(
        screen.getByRole('button', { name: 'Change avatar' })
      ).toBeDisabled()

      await user.upload(
        button.previousElementSibling as HTMLInputElement,
        png()
      )
      await user.upload(fileInputOf('Change avatar'), png())
      expect(blossom.upload).not.toHaveBeenCalled()
    })
  })
})
