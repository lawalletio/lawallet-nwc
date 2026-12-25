import { Suspense } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('@/components/admin/stat-card', async () =>
  (await import('@/tests/helpers/admin-page')).statCardMock()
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
      <div role="dialog" aria-label={`Edit ${poll?.title}`}>
        <button onClick={onSaved}>Save poll</button>
      </div>
    ) : null
}))

import PollDashboardPage from '@/app/admin/tools/polls/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { truncateNpub } from '@/lib/client/format'
import { Role } from '@/lib/auth/permissions'

const ID = 'poll-1'
const POLL = `/api/admin/polls/${ID}`
const RESULTS = `${POLL}/results`
const ANSWERS = `${POLL}/custom-answers`
const VOTER = '/api/admin/polls/voters'
const NPUB_A =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'
const NPUB_B =
  '71a8c14c1407c113601079c4302dab36460f0ccd0ad506f1f2dc73b5100e4f3c'
const VOTED_AT = '2026-10-01T10:00:00.000Z'

function poll(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    slug: 'next-feature',
    title: 'What should we build next?',
    description: 'Rank them',
    type: 'RANKING',
    options: [
      { id: 'a', label: 'Cards' },
      { id: 'b', label: 'Swaps' },
      { id: 'c', label: 'Zaps' }
    ],
    allowCustom: true,
    updatable: false,
    status: 'OPEN',
    createdAt: VOTED_AT,
    updatedAt: VOTED_AT,
    responseCount: 2,
    lastResponseAt: VOTED_AT,
    ...overrides
  }
}

const ana = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u-ana',
  lightningAddress: 'ana@lawallet.io',
  npub: NPUB_A,
  choices: ['a', 'b'],
  updatedAt: VOTED_AT,
  ...overrides
})
const anon = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u-anon',
  npub: NPUB_B,
  choices: ['custom:nfc rings', 'a'],
  updatedAt: VOTED_AT,
  ...overrides
})

function results(overrides: Record<string, unknown> = {}) {
  return {
    total: 2,
    dismissed: 0,
    updatedAt: VOTED_AT,
    firstChoice: [
      { choice: 'a', label: 'Cards', count: 1 },
      { choice: 'custom:nfc rings', label: 'nfc rings', count: 1 },
      { choice: 'b', label: 'Swaps', count: 0 }
    ],
    scores: [
      { choice: 'a', label: 'Cards', points: 3, skipped: 0, avgPosition: 1.5 },
      { choice: 'b', label: 'Swaps', points: 1, skipped: 1, avgPosition: 2 },
      { choice: 'c', label: 'Zaps', points: 0, skipped: 2, avgPosition: null }
    ],
    custom: [
      { label: 'nfc rings', count: 1, merged: ['n.f.c rings'] },
      { label: 'stickers', count: 1 }
    ],
    voters: [ana(), anon()],
    ...overrides
  }
}

const NO_VOTES = {
  total: 0,
  dismissed: 0,
  updatedAt: null,
  firstChoice: [],
  scores: [],
  custom: [],
  voters: []
}

async function renderPage() {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <PollDashboardPage {...createParamsPromise({ id: ID })} />
      </Suspense>
    )
  })
}

/** Serves the poll and its results, then waits for both to be on screen. */
async function showPoll(
  pollOverrides: Record<string, unknown> = {},
  resultOverrides: Record<string, unknown> = {}
) {
  const polls = respond('get', POLL, poll(pollOverrides))
  const tallies = respond('get', RESULTS, results(resultOverrides))
  await renderPage()
  await waitFor(() =>
    expect(screen.getByRole('group', { name: 'Responses' })).toHaveAttribute(
      'aria-busy',
      'false'
    )
  )
  return { polls, tallies }
}

const stat = (name: string) => within(screen.getByRole('group', { name }))
const card = (title: string) =>
  within(
    // CardTitle → CardHeader → Card
    screen.getByText(title).parentElement!.parentElement!
  )
const voterRow = (name: string) =>
  within(screen.getByText(name).closest('tr') as HTMLElement)

beforeEach(() => {
  clearApiCache()
  resetPage()
  toast.success.mockReset()
  toast.error.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('/admin/tools/polls/[id]', () => {
  describe('who may see it', () => {
    it('sends a non-admin back to Tools without requesting the poll or its results', async () => {
      signInAs(Role.OPERATOR)
      const polls = respond('get', POLL, poll())
      const tallies = respond('get', RESULTS, results())
      await renderPage()

      await waitFor(() =>
        expect(nav.router.replace).toHaveBeenCalledWith('/admin/tools')
      )
      await settle()
      expect(polls).toHaveLength(0)
      expect(tallies).toHaveLength(0)
      expect(screen.queryByRole('button', { name: /Close/ })).toBeNull()
    })

    it('waits for the session before deciding, without redirecting or fetching', async () => {
      signInAs(null, { status: 'loading' })
      const polls = respond('get', POLL, poll())
      await renderPage()

      await settle()
      expect(nav.router.replace).not.toHaveBeenCalled()
      expect(polls).toHaveLength(0)
    })
  })

  describe('loading', () => {
    it('says the poll was not found for an id that does not exist', async () => {
      respondError('get', POLL, 404, 'Poll not found')
      respondError('get', RESULTS, 404, 'Poll not found')
      await renderPage()

      expect(await screen.findByText(/not found/i)).toBeInTheDocument()
    })

    it('shows an error with a retry when only the results fail to load', async () => {
      respond('get', POLL, poll())
      respondError('get', RESULTS, 500, 'database unavailable')
      await renderPage()

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.getByText('What should we build next?')).toBeInTheDocument()
      expect(screen.queryByRole('group', { name: 'Responses' })).toBeNull()

      respond('get', RESULTS, results())
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(
        await screen.findByRole('group', { name: 'Responses' })
      ).toBeInTheDocument()
      expect(screen.queryByText('database unavailable')).toBeNull()
    })

    it('never shows a tally before the results have loaded', async () => {
      respond('get', POLL, poll())
      let release = () => {}
      server.use(
        http.get(
          `*${RESULTS}`,
          () =>
            new Promise<Response>(resolve => {
              release = () => resolve(new Response(null, { status: 503 }))
            })
        )
      )
      await renderPage()

      expect(
        await screen.findByText('What should we build next?')
      ).toBeInTheDocument()
      expect(screen.getByRole('group', { name: 'Responses' })).toHaveAttribute(
        'aria-busy',
        'true'
      )
      expect(screen.queryByText('No votes yet.')).toBeNull()
      expect(screen.queryByText('No responses yet.')).toBeNull()
      await act(async () => release())
    })
  })

  describe('a ranking poll', () => {
    it('shows the poll header, the Borda leader and each first-choice share', async () => {
      await showPoll()

      expect(screen.getByText('Open')).toBeInTheDocument()
      expect(screen.getByText('/api/polls/next-feature')).toBeInTheDocument()
      expect(
        screen.getByText('Ranking · 3 options + custom')
      ).toBeInTheDocument()
      expect(screen.getByText('One-time')).toBeInTheDocument()
      expect(stat('Responses').getByText('2')).toBeInTheDocument()
      expect(stat('Top pick').getByText('Cards')).toBeInTheDocument()
      expect(
        stat('Top pick').getByText('Highest Borda score')
      ).toBeInTheDocument()
      expect(stat('Custom answers').getByText('2')).toBeInTheDocument()
      expect(stat('Custom answers').getByText('2 distinct')).toBeInTheDocument()

      const shares = card('First choice')
        .getAllByRole('listitem')
        .map(li => li.textContent)
      expect(shares).toEqual(['Cards150%', 'nfc rings150%', 'Swaps00%'])

      const ranking = card('Ranking score').getAllByRole('listitem')
      expect(ranking[0]).toHaveTextContent('1Cardsavg #1.53 pts')
      expect(ranking[1]).toHaveTextContent('skipped by 1')
      expect(ranking[2]).toHaveTextContent('avg #—')
    })

    it("lists each voter's picks by option label, with a written-in answer as typed", async () => {
      await showPoll()

      const picks = voterRow('ana@lawallet.io')
        .getAllByRole('listitem')
        .map(li => li.textContent)
      expect(picks).toEqual(['1Cards', '2Swaps'])
      expect(
        voterRow('ana@lawallet.io').getByRole('link', {
          name: /ana@lawallet\.io/
        })
      ).toHaveAttribute('href', '/admin/users/u-ana')

      const anonymous = voterRow(truncateNpub(NPUB_B))
      expect(
        anonymous.getAllByRole('listitem').map(li => li.textContent)
      ).toEqual(['1nfc rings', '2Cards'])
      expect(screen.getByText('2 counted — newest first.')).toBeInTheDocument()
    })

    it('says so in every panel when nobody has voted', async () => {
      await showPoll({}, NO_VOTES)

      expect(stat('Top pick').getByText('—')).toBeInTheDocument()
      expect(stat('Last vote').getByText('No votes yet')).toBeInTheDocument()
      expect(screen.getByText('No votes yet.')).toBeInTheDocument()
      expect(screen.getByText('No rankings yet.')).toBeInTheDocument()
      expect(
        screen.getByText('Nobody wrote in their own answer yet.')
      ).toBeInTheDocument()
      expect(screen.getByText('No responses yet.')).toBeInTheDocument()
    })

    it('pages the voters twenty at a time', async () => {
      const voters = Array.from({ length: 25 }, (_, i) =>
        ana({ userId: `u-${i}`, lightningAddress: `voter${i}@lawallet.io` })
      )
      const user = userEvent.setup()
      await showPoll({}, { voters, total: 25 })

      expect(screen.getByText('voter19@lawallet.io')).toBeInTheDocument()
      expect(screen.queryByText('voter20@lawallet.io')).toBeNull()

      await user.click(screen.getByRole('button', { name: /Next/ }))

      expect(screen.getByText('voter24@lawallet.io')).toBeInTheDocument()
      expect(screen.queryByText('voter0@lawallet.io')).toBeNull()
    })
  })

  describe('a free-text poll', () => {
    it('reports answers instead of choices and shows what each voter wrote', async () => {
      await showPoll(
        { type: 'TEXT', options: [], allowCustom: false, updatable: true },
        {
          firstChoice: [],
          scores: [],
          custom: [{ label: 'more relays', count: 2 }],
          voters: [ana({ choices: ['custom:More relays'] })]
        }
      )

      expect(screen.getByText('Free text')).toBeInTheDocument()
      expect(screen.queryByText('One-time')).toBeNull()
      expect(stat('Top answer').getByText('more relays')).toBeInTheDocument()
      expect(stat('Distinct answers').getByText('1')).toBeInTheDocument()
      expect(screen.queryByText('First choice')).toBeNull()
      expect(screen.queryByText('Ranking score')).toBeNull()
      expect(screen.getByText('Answers')).toBeInTheDocument()
      expect(
        voterRow('ana@lawallet.io').getByText('More relays')
      ).toBeInTheDocument()
    })
  })

  describe('a single-choice poll without write-ins', () => {
    it('shows the most-picked option and no ranking or custom-answer panel', async () => {
      await showPoll(
        { type: 'SINGLE_CHOICE', allowCustom: false },
        { scores: [], custom: [] }
      )

      expect(
        screen.getByText('Multiple choice · 3 options')
      ).toBeInTheDocument()
      expect(
        stat('Top pick').getByText('Most first choices')
      ).toBeInTheDocument()
      expect(stat('Top pick').getByText('Cards')).toBeInTheDocument()
      expect(screen.queryByText('Ranking score')).toBeNull()
      expect(screen.queryByText(/Grouped case-insensitively/)).toBeNull()
    })
  })

  describe('opening and closing the poll', () => {
    it('closes an open poll with one request, on the first click, and then offers to reopen it', async () => {
      await showPoll()
      const patches = respond('patch', POLL, poll({ status: 'CLOSED' }))
      respond('get', POLL, poll({ status: 'CLOSED' }))
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Close' }))

      expect(
        await screen.findByRole('button', { name: 'Reopen' })
      ).toBeInTheDocument()
      expect(patches.map(r => r.body)).toEqual([{ status: 'CLOSED' }])
      expect(toast.success).toHaveBeenCalledWith('Poll closed')
      expect(screen.getByText('Closed')).toBeInTheDocument()
    })

    it("shows the server's message when closing is refused and leaves the poll open", async () => {
      await showPoll()
      const patches = respondError('patch', POLL, 409, 'Poll is locked')
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Close' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Poll is locked')
      )
      expect(patches).toHaveLength(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(screen.getByText('Open')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    })

    it('publishes a draft by opening it', async () => {
      await showPoll({ status: 'DRAFT' })
      const patches = respond('patch', POLL, poll())
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Publish' }))

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Poll is open')
      )
      expect(patches.map(r => r.body)).toEqual([{ status: 'OPEN' }])
    })

    it('opens the editor on this poll and reloads it after a save', async () => {
      const { polls } = await showPoll()
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Edit' }))
      await user.click(
        within(
          screen.getByRole('dialog', {
            name: 'Edit What should we build next?'
          })
        ).getByRole('button', { name: 'Save poll' })
      )

      await waitFor(() => expect(polls).toHaveLength(2))
    })
  })

  describe('dismissing a voter', () => {
    it('excludes the voter from every poll with one request and reloads the tally', async () => {
      const { tallies } = await showPoll()
      let release!: () => void
      const patches: unknown[] = []
      server.use(
        http.patch(`*${VOTER}/u-ana`, async ({ request }) => {
          patches.push(await request.json())
          await new Promise<void>(resolve => (release = resolve))
          return HttpResponse.json({ ok: true })
        })
      )
      const user = userEvent.setup()

      const dismiss = voterRow('ana@lawallet.io').getByRole('button', {
        name: 'Dismiss voter'
      })
      await user.click(dismiss)
      await waitFor(() => expect(dismiss).toBeDisabled())
      await user.click(dismiss)
      release()

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'Voter dismissed from all polls'
        )
      )
      expect(patches).toEqual([{ dismissed: true }])
      await waitFor(() => expect(tallies).toHaveLength(2))
    })

    it('marks a dismissed voter as not counted and restores them on request', async () => {
      await showPoll(
        {},
        { total: 1, dismissed: 1, voters: [anon(), ana({ dismissed: true })] }
      )
      const patches = respond('patch', `${VOTER}/u-ana`, { ok: true })
      const user = userEvent.setup()

      expect(
        screen.getByText(
          '1 counted, 1 dismissed — newest first, dismissed last.'
        )
      ).toBeInTheDocument()
      expect(
        voterRow('ana@lawallet.io').getByText(
          'Dismissed · not counted in any poll'
        )
      ).toBeInTheDocument()

      await user.click(
        voterRow('ana@lawallet.io').getByRole('button', {
          name: 'Restore voter'
        })
      )

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Voter restored')
      )
      expect(patches.map(r => r.body)).toEqual([{ dismissed: false }])
    })

    it("shows the server's message when the dismissal is refused and keeps the voter counted", async () => {
      const { tallies } = await showPoll()
      respondError('patch', `${VOTER}/u-ana`, 403, 'Not allowed')
      const user = userEvent.setup()

      await user.click(
        voterRow('ana@lawallet.io').getByRole('button', {
          name: 'Dismiss voter'
        })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Not allowed')
      )
      await settle()
      expect(tallies).toHaveLength(1)
      expect(
        voterRow('ana@lawallet.io').getByRole('button', {
          name: 'Dismiss voter'
        })
      ).toBeEnabled()
    })
  })

  describe('renaming a written-in answer', () => {
    async function startRenaming(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole('button', { name: /nfc rings/ }))
      return screen.getByLabelText('Rename “nfc rings”')
    }

    it('shows which spellings were merged into an answer', async () => {
      await showPoll()

      expect(screen.getByText('Merged: n.f.c rings')).toBeInTheDocument()
    })

    it('renames the answer for the whole poll on Enter and reloads the tally', async () => {
      const { tallies } = await showPoll()
      const puts = respond('put', ANSWERS, { ok: true })
      const user = userEvent.setup()

      const input = await startRenaming(user)
      await user.clear(input)
      await user.type(input, 'NFC rings 2{Enter}')

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Renamed to “NFC rings 2”')
      )
      expect(puts.map(r => r.body)).toEqual([
        { from: 'nfc rings', to: 'NFC rings 2' }
      ])
      await waitFor(() => expect(tallies).toHaveLength(2))
      await waitFor(() => expect(screen.queryByLabelText(/^Rename/)).toBeNull())
    })

    it('says the answers were merged when the new name is another existing answer', async () => {
      await showPoll()
      respond('put', ANSWERS, { ok: true })
      const user = userEvent.setup()

      const input = await startRenaming(user)
      await user.clear(input)
      await user.type(input, 'Stickers{Enter}')

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Merged into “Stickers”')
      )
    })

    it('sends nothing when the rename is cancelled or the text is unchanged', async () => {
      await showPoll()
      const puts = respond('put', ANSWERS, { ok: true })
      const user = userEvent.setup()

      const input = await startRenaming(user)
      await user.type(input, ' again{Escape}')
      expect(screen.queryByLabelText(/^Rename/)).toBeNull()

      await user.type(await startRenaming(user), '{Enter}')
      expect(screen.queryByLabelText(/^Rename/)).toBeNull()

      await settle()
      expect(puts).toHaveLength(0)
      expect(
        screen.getByRole('button', { name: /nfc rings/ })
      ).toBeInTheDocument()
    })

    it("shows the server's message when the rename is refused and keeps the draft open", async () => {
      await showPoll()
      respondError('put', ANSWERS, 400, 'Answer is too long')
      const user = userEvent.setup()

      const input = await startRenaming(user)
      await user.clear(input)
      await user.type(input, 'rings{Enter}')

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Answer is too long')
      )
      expect(screen.getByLabelText('Rename “nfc rings”')).toHaveValue('rings')
    })
  })

  describe('live refresh', () => {
    it('re-pulls the poll and its results every 10 seconds', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const { polls, tallies } = await showPoll()

      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      // `waitFor` polls on an interval of its own.
      vi.useRealTimers()

      await waitFor(() => {
        expect(tallies).toHaveLength(2)
        expect(polls).toHaveLength(2)
      })
    })
  })
})
