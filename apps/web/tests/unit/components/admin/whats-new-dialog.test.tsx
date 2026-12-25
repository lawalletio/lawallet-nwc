import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { settle } from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({ loadReleases: vi.fn(), toast: vi.fn() }))

// The notes come from markdown bundled at build time; the dialog only needs
// the parsed releases.
vi.mock('@/lib/client/changelog', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/changelog')>()),
  loadReleases: mocks.loadReleases
}))
vi.mock('sonner', () => ({ toast: mocks.toast }))

import { WhatsNewDialog } from '@/components/admin/whats-new-dialog'
import { RELEASES_URL, type Release } from '@/lib/client/changelog'
import packageJson from '@/package.json'

const VERSION = packageJson.version
const SEEN_KEY = 'lawallet-whats-new-seen'
const NEVER_KEY = 'lawallet-whats-new-never'

function release(version: string, overrides: Partial<Release> = {}): Release {
  return {
    version,
    date: '2026-12-01',
    image: null,
    body: `Notes for ${version}.`,
    url: `${RELEASES_URL}/releases/tag/v${version}`,
    ...overrides
  }
}

const onOpenChange = vi.fn()

function Harness({
  autoOpen,
  initialOpen
}: {
  autoOpen: boolean
  initialOpen: boolean
}) {
  const [open, setOpen] = useState(initialOpen)
  return (
    <WhatsNewDialog
      open={open}
      autoOpen={autoOpen}
      onOpenChange={next => {
        onOpenChange(next)
        setOpen(next)
      }}
    />
  )
}

function renderDialog({ autoOpen = true, open = false } = {}) {
  return render(<Harness autoOpen={autoOpen} initialOpen={open} />)
}

beforeEach(() => {
  localStorage.clear()
  onOpenChange.mockReset()
  mocks.toast.mockReset()
  mocks.loadReleases.mockReset()
  mocks.loadReleases.mockResolvedValue([release(VERSION)])
})

describe('WhatsNewDialog opening by itself after an update', () => {
  it('shows the notes of the version that was just installed', async () => {
    renderDialog()

    const dialog = within(await screen.findByRole('dialog'))
    expect(
      dialog.getByRole('heading', { name: `What’s new in v${VERSION}` })
    ).toBeInTheDocument()
    expect(dialog.getByText(`Notes for ${VERSION}.`)).toBeInTheDocument()
    expect(
      dialog.getByRole('link', { name: 'Full release notes' })
    ).toHaveAttribute('href', `${RELEASES_URL}/releases/tag/v${VERSION}`)
  })

  it('remembers the version once acknowledged and does not come back for it', async () => {
    const user = userEvent.setup()
    const { unmount } = renderDialog()

    await user.click(await screen.findByRole('button', { name: 'Got it' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(localStorage.getItem(SEEN_KEY)).toBe(VERSION)
    expect(localStorage.getItem(NEVER_KEY)).toBeNull()
    expect(onOpenChange).toHaveBeenCalledWith(false)

    unmount()
    mocks.loadReleases.mockClear()
    renderDialog()
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.loadReleases).not.toHaveBeenCalled()
  })

  it('counts dismissing with Escape as having seen the notes', async () => {
    const user = userEvent.setup()
    renderDialog()
    await screen.findByRole('dialog')

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(localStorage.getItem(SEEN_KEY)).toBe(VERSION)
  })

  it('comes back for the next version after an older one was acknowledged', async () => {
    localStorage.setItem(SEEN_KEY, '0.0.1')
    renderDialog()

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('stops opening by itself for good when asked, and says where the notes still are', async () => {
    const user = userEvent.setup()
    const { unmount } = renderDialog()

    await user.click(
      await screen.findByRole('button', { name: 'Never display this again' })
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(localStorage.getItem(NEVER_KEY)).toBe('1')
    expect(mocks.toast).toHaveBeenCalledWith(
      'Release notes won’t open by themselves anymore',
      {
        description: 'Click the version in the sidebar to read them anytime.'
      }
    )

    // A later version is installed: still silent.
    unmount()
    localStorage.setItem(SEEN_KEY, '0.0.1')
    mocks.loadReleases.mockClear()
    renderDialog()
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.loadReleases).not.toHaveBeenCalled()
  })

  it('stays closed while the shell is disabled', async () => {
    renderDialog({ autoOpen: false })
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.loadReleases).not.toHaveBeenCalled()
  })

  it.each([
    ['the running version has no notes', [release('0.0.1')]],
    ['there are no notes at all', []]
  ])('stays closed when %s', async (_label, releases) => {
    mocks.loadReleases.mockResolvedValue(releases)
    renderDialog()
    await waitFor(() => expect(mocks.loadReleases).toHaveBeenCalled())
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(SEEN_KEY)).toBeNull()
  })
})

describe('WhatsNewDialog opened from the sidebar version', () => {
  it('lists the latest releases, newest first, marking the installed one', async () => {
    mocks.loadReleases.mockResolvedValue([
      release(VERSION, { date: '2026-12-20' }),
      release('0.9.0', { date: null }),
      release('0.8.0', { date: '2026-10-02' })
    ])
    renderDialog({ autoOpen: false, open: true })

    const dialog = within(await screen.findByRole('dialog'))
    expect(
      dialog.getByRole('heading', { name: 'Release notes' })
    ).toBeInTheDocument()
    await waitFor(() =>
      expect(
        dialog
          .getAllByRole('heading', { level: 3 })
          .map(heading => heading.textContent)
      ).toEqual([`v${VERSION}`, 'v0.9.0', 'v0.8.0'])
    )
    expect(dialog.getAllByText('Installed')).toHaveLength(1)
    expect(dialog.getByText('2026-12-20')).toBeInTheDocument()
    expect(dialog.getByText('2026-10-02')).toBeInTheDocument()
    expect(dialog.getByText('Notes for 0.8.0.')).toBeInTheDocument()
    // Asked for the five latest, up to the running version.
    expect(mocks.loadReleases).toHaveBeenCalledWith(VERSION, 5)
  })

  it('closes without touching what the browser has seen or offering to silence it', async () => {
    const user = userEvent.setup()
    renderDialog({ autoOpen: false, open: true })
    const dialog = within(await screen.findByRole('dialog'))

    expect(
      dialog.queryByRole('button', { name: 'Never display this again' })
    ).toBeNull()
    await user.click(dialog.getByRole('button', { name: 'Got it' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(localStorage.getItem(SEEN_KEY)).toBeNull()
    expect(localStorage.getItem(NEVER_KEY)).toBeNull()
  })
})

describe('WhatsNewDialog release notes formatting', () => {
  async function renderNotes(overrides: Partial<Release>) {
    mocks.loadReleases.mockResolvedValue([release(VERSION, overrides)])
    renderDialog()
    return within(await screen.findByRole('dialog'))
  }

  it('renders paragraphs, bullets, emphasis and code', async () => {
    const dialog = await renderNotes({
      body: 'Cards got **faster taps** and a new\n`lw-card` surface.\n\n- Paid registration\n- Relay cooldown'
    })

    expect(dialog.getByText('faster taps')).toBeInTheDocument()
    expect(dialog.getByText('lw-card')).toBeInTheDocument()
    expect(
      dialog.getAllByRole('listitem').map(item => item.textContent)
    ).toEqual(['Paid registration', 'Relay cooldown'])
    // The markers themselves are not shown.
    expect(dialog.queryByText(/\*\*|`/)).toBeNull()
  })

  it('links web URLs and pull request references in a new tab', async () => {
    const dialog = await renderNotes({
      body: '- See [the docs](https://docs.lawallet.io/paid)\n- Fixed the relay wedge #428'
    })

    const docs = dialog.getByRole('link', { name: 'the docs' })
    expect(docs).toHaveAttribute('href', 'https://docs.lawallet.io/paid')
    expect(docs).toHaveAttribute('target', '_blank')
    expect(docs).toHaveAttribute('rel', 'noopener noreferrer')
    expect(dialog.getByRole('link', { name: '#428' })).toHaveAttribute(
      'href',
      `${RELEASES_URL}/pull/428`
    )
  })

  it('never turns a non-web link from the notes into something clickable', async () => {
    const dialog = await renderNotes({
      body: 'Read [this](javascript:alert) or [that](/admin/settings).'
    })

    expect(dialog.getByText(/Read this or that/)).toBeInTheDocument()
    expect(dialog.queryByRole('link', { name: 'this' })).toBeNull()
    expect(dialog.queryByRole('link', { name: 'that' })).toBeNull()
  })

  it("shows the release's image with its description", async () => {
    const dialog = await renderNotes({
      image: { alt: 'The new card page', src: 'https://cdn.example.com/r.png' }
    })

    expect(
      dialog.getByRole('img', { name: 'The new card page' })
    ).toHaveAttribute('src', 'https://cdn.example.com/r.png')
  })
})
