import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

vi.mock('@/components/admin/polls/poll-form-dialog', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/components/admin/polls/poll-form-dialog')
  >()),
  PollFormDialog: ({
    open,
    poll,
    onSaved
  }: {
    open: boolean
    poll: { title: string } | null
    onSaved: () => void
  }) =>
    open ? (
      <div
        role="dialog"
        aria-label={poll ? `Edit ${poll.title}` : 'Create a poll'}
      >
        <button onClick={onSaved}>Save poll</button>
      </div>
    ) : null
}))
vi.mock('@/components/admin/polls/top-voters-card', () => ({
  TopVotersCard: ({
    pollCount,
    onChange
  }: {
    pollCount: number
    onChange: () => void
  }) => (
    <section aria-label="Top voters">
      Across {pollCount} polls
      <button onClick={onChange}>Voter changed</button>
    </section>
  )
}))

import PollsPage from '@/app/admin/tools/polls/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

const POLLS = '/api/admin/polls'

function poll(overrides: Record<string, unknown> = {}) {
  return {
    id: 'poll-1',
    slug: 'next-feature',
    title: 'What next?',
    type: 'RANKING',
    options: [
      { id: 'a', label: 'Cards' },
      { id: 'b', label: 'Swaps' }
    ],
    allowCustom: true,
    updatable: true,
    status: 'OPEN',
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    responseCount: 12,
    lastResponseAt: null,
    ...overrides
  }
}

const DRAFT = poll({
  id: 'poll-2',
  slug: 'feedback',
  title: 'Any feedback?',
  type: 'TEXT',
  options: [],
  allowCustom: false,
  updatable: false,
  status: 'DRAFT',
  responseCount: 0
})

async function showPolls(polls: unknown[] = [poll(), DRAFT]) {
  const lists = respond('get', POLLS, polls)
  render(<PollsPage />)
  if (polls.length) await screen.findByText('What next?')
  return lists
}

async function openActions(
  user: ReturnType<typeof userEvent.setup>,
  index = 0
) {
  await user.click(screen.getAllByRole('button', { name: 'Actions' })[index])
  return within(await screen.findByRole('menu'))
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('/admin/tools/polls', () => {
  describe('who may see it', () => {
    it('tells a non-admin that polls are admin-only, sends them back to Tools and requests no polls', async () => {
      signInAs(Role.OPERATOR)
      const lists = respond('get', POLLS, [poll()])
      render(<PollsPage />)

      await waitFor(() =>
        expect(nav.router.replace).toHaveBeenCalledWith('/admin/tools')
      )
      expect(toast.error).toHaveBeenCalledWith(
        'Only administrators can manage polls.',
        { id: 'polls-admin-only' }
      )
      await settle()
      expect(lists).toHaveLength(0)
      expect(screen.queryByRole('button', { name: 'New poll' })).toBeNull()
      expect(screen.queryByText('What next?')).toBeNull()
    })
  })

  describe('loading', () => {
    // A failed load leaves a blank page under the title: no polls, no empty
    // state, no error. It should show the failure and a retry.
    it.fails(
      'shows an error with a retry when the polls fail to load',
      async () => {
        respondError('get', POLLS, 500, 'database unavailable')
        render(<PollsPage />)

        expect(
          await screen.findByRole('button', { name: /retry|try again/i })
        ).toBeInTheDocument()
      }
    )

    it('invites the admin to create the first poll when there are none', async () => {
      const user = userEvent.setup()
      await showPolls([])

      expect(await screen.findByText('No polls yet.')).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Top voters' })).toBeNull()

      await user.click(screen.getAllByRole('button', { name: 'New poll' })[1])

      expect(
        screen.getByRole('dialog', { name: 'Create a poll' })
      ).toBeInTheDocument()
    })

    it('lists each poll with its state, kind and responses, linked to its results', async () => {
      await showPolls([
        poll({
          lastResponseAt: new Date(Date.now() - 3_600_000).toISOString()
        }),
        DRAFT
      ])

      expect(screen.getByText('Open')).toBeInTheDocument()
      expect(screen.getByText('Draft')).toBeInTheDocument()
      expect(
        screen.getByText('Ranking · 2 options + custom')
      ).toBeInTheDocument()
      expect(screen.getByText('Free text')).toBeInTheDocument()
      expect(screen.getByText('One-time')).toBeInTheDocument()
      expect(screen.getByText('12')).toBeInTheDocument()
      expect(screen.getByText(/^last /)).toBeInTheDocument()
      expect(screen.getByText('responses')).toBeInTheDocument()
      expect(
        screen.getAllByRole('link', { name: 'Results' })[0]
      ).toHaveAttribute('href', '/admin/tools/polls/poll-1')
      expect(
        screen.getByRole('region', { name: 'Top voters' })
      ).toHaveTextContent('Across 2 polls')
    })

    it('reloads the list when a voter is dismissed or a poll is saved', async () => {
      const lists = await showPolls()
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Voter changed' }))
      await waitFor(() => expect(lists).toHaveLength(2))

      await user.click(
        (await openActions(user)).getByRole('menuitem', { name: 'Edit' })
      )
      await user.click(
        within(
          await screen.findByRole('dialog', { name: 'Edit What next?' })
        ).getByRole('button', { name: 'Save poll' })
      )
      await waitFor(() => expect(lists).toHaveLength(3))
    })
  })

  describe('deleting a poll', () => {
    async function openDelete(
      user: ReturnType<typeof userEvent.setup>,
      index = 0
    ) {
      await user.click(
        (await openActions(user, index)).getByRole('menuitem', {
          name: 'Delete'
        })
      )
      return within(await screen.findByRole('alertdialog'))
    }

    it('warns how many responses go with it and deletes nothing when cancelled', async () => {
      await showPolls()
      const deletes = respond('delete', `${POLLS}/poll-1`, { ok: true })
      const user = userEvent.setup()

      const dialog = await openDelete(user)

      expect(
        dialog.getByRole('heading', { name: 'Delete “What next?”?' })
      ).toBeInTheDocument()
      expect(
        dialog.getByText(/removes the poll and its 12\s+responses/)
      ).toBeInTheDocument()
      await settle()
      expect(deletes).toHaveLength(0)

      await user.click(dialog.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await settle()
      expect(deletes).toHaveLength(0)
      expect(screen.getByText('What next?')).toBeInTheDocument()
    })

    it('deletes the chosen poll, once, after the confirmation', async () => {
      await showPolls()
      const others = respond('delete', `${POLLS}/poll-1`, { ok: true })
      const deletes = respond('delete', `${POLLS}/poll-2`, { ok: true })
      respond('get', POLLS, [poll()])
      const user = userEvent.setup()

      const dialog = await openDelete(user, 1)
      expect(
        dialog.getByRole('heading', { name: 'Delete “Any feedback?”?' })
      ).toBeInTheDocument()
      await user.click(dialog.getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(screen.queryByText('Any feedback?')).toBeNull()
      )
      expect(deletes).toHaveLength(1)
      expect(others).toHaveLength(0)
      expect(toast.success).toHaveBeenCalledWith('Poll deleted')
      expect(screen.getByText('What next?')).toBeInTheDocument()
    })

    it("shows the server's message when the delete is refused and keeps the poll listed", async () => {
      await showPolls()
      const deletes = respondError(
        'delete',
        `${POLLS}/poll-1`,
        404,
        'Poll not found'
      )
      const user = userEvent.setup()

      const dialog = await openDelete(user)
      await user.click(dialog.getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Poll not found')
      )
      expect(deletes).toHaveLength(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(screen.getByText('What next?')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    })
  })

  describe('opening and closing a poll', () => {
    it('closes an open poll with one request and reloads the list', async () => {
      const lists = await showPolls()
      const patches = respond('patch', `${POLLS}/poll-1`, { ok: true })
      const user = userEvent.setup()

      await user.click(
        (await openActions(user)).getByRole('menuitem', { name: 'Close' })
      )

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Poll closed')
      )
      expect(patches.map(r => r.body)).toEqual([{ status: 'CLOSED' }])
      await waitFor(() => expect(lists).toHaveLength(2))
    })

    it('publishes a draft by opening it', async () => {
      await showPolls()
      const patches = respond('patch', `${POLLS}/poll-2`, { ok: true })
      const user = userEvent.setup()

      await user.click(
        (await openActions(user, 1)).getByRole('menuitem', { name: 'Publish' })
      )

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Poll is open')
      )
      expect(patches.map(r => r.body)).toEqual([{ status: 'OPEN' }])
    })

    it('offers to reopen a closed poll', async () => {
      await showPolls([poll({ status: 'CLOSED' })])
      const user = userEvent.setup()

      const menu = await openActions(user)

      expect(menu.getByRole('menuitem', { name: 'Reopen' })).toBeInTheDocument()
      expect(menu.queryByRole('menuitem', { name: 'Close' })).toBeNull()
    })

    it("shows the server's message when the change is refused and leaves the poll as it was", async () => {
      const lists = await showPolls()
      respondError('patch', `${POLLS}/poll-1`, 409, 'Poll is locked')
      const user = userEvent.setup()

      await user.click(
        (await openActions(user)).getByRole('menuitem', { name: 'Close' })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Poll is locked')
      )
      await settle()
      expect(lists).toHaveLength(1)
      expect(screen.getByText('Open')).toBeInTheDocument()
    })
  })
})
