import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

import { TopVotersCard } from '@/components/admin/polls/top-voters-card'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { truncateNpub } from '@/lib/client/format'

const VOTERS = '/api/admin/polls/voters'
const PUBKEY_A =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'
const PUBKEY_B =
  '71a8c14c1407c113601079c4302dab36460f0ccd0ad506f1f2dc73b5100e4f3c'

const ana = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u-ana',
  lightningAddress: 'ana@lawallet.io',
  npub: PUBKEY_A,
  responseCount: 4,
  lastVoteAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...overrides
})
const anon = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u-anon',
  npub: PUBKEY_B,
  responseCount: 1,
  lastVoteAt: null,
  ...overrides
})
const page = (items: unknown[], total = items.length, n = 1) => ({
  items,
  total,
  page: n,
  pageSize: 10
})

function renderCard() {
  const onChange = vi.fn()
  render(<TopVotersCard pollCount={5} onChange={onChange} />)
  return { onChange }
}

const row = (text: string) =>
  within(screen.getByText(text).closest('tr') as HTMLElement)

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('TopVotersCard', () => {
  it('says nobody voted yet when there are no voters', async () => {
    respond('get', VOTERS, page([]))
    renderCard()

    expect(await screen.findByText('No votes yet.')).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('does not say nobody voted when the list cannot be loaded', async () => {
    respondError('get', VOTERS, 500, 'Something broke')
    renderCard()
    await settle()

    expect(screen.queryByText('No votes yet.')).toBeNull()
    expect(screen.getByText('Something broke')).toBeInTheDocument()

    respond('get', VOTERS, page([ana()]))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByText(/^1 people answered at least one poll/)
    ).toBeInTheDocument()
  })

  it('ranks voters by how many of the polls they answered', async () => {
    const seen = respond('get', VOTERS, page([ana(), anon()]))
    renderCard()

    expect(
      await screen.findByText(/^2 people answered at least one poll/)
    ).toBeInTheDocument()
    expect(row('ana@lawallet.io').getByText('1')).toBeInTheDocument()
    expect(row('ana@lawallet.io').getByText('4')).toBeInTheDocument()
    expect(row('ana@lawallet.io').getByText('/ 5')).toBeInTheDocument()
    expect(
      row('ana@lawallet.io').getByRole('link', { name: /ana@lawallet\.io/ })
    ).toHaveAttribute('href', '/admin/users/u-ana')
    expect(seen.map(r => r.path)).toEqual([`${VOTERS}?page=1&pageSize=10`])
  })

  it('identifies a voter without a lightning address by their npub', async () => {
    respond('get', VOTERS, page([anon()]))
    renderCard()

    const npub = truncateNpub(PUBKEY_B)
    expect(await screen.findByText(npub)).toBeInTheDocument()
    expect(row(npub).getByText('—')).toBeInTheDocument()
  })

  describe('dismissing a voter', () => {
    it('excludes the voter from every poll, reloads the list and tells the page', async () => {
      const seen = respond('get', VOTERS, calls =>
        page([calls.length > 1 ? ana({ dismissed: true }) : ana()])
      )
      const patched = respond('patch', `${VOTERS}/u-ana`, { ok: true })
      const user = userEvent.setup()
      const { onChange } = renderCard()

      await user.click(
        await screen.findByRole('button', { name: 'Dismiss voter' })
      )

      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ dismissed: true }])
      expect(toast.success).toHaveBeenCalledWith(
        'Voter dismissed from all polls'
      )
      expect(seen).toHaveLength(2)
      expect(
        screen.getByText('Dismissed · not counted in any poll')
      ).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Restore voter' })
      ).toBeInTheDocument()
    })

    it('counts a dismissed voter again when restored', async () => {
      respond('get', VOTERS, page([ana({ dismissed: true })]))
      const patched = respond('patch', `${VOTERS}/u-ana`, { ok: true })
      const user = userEvent.setup()
      const { onChange } = renderCard()

      await user.click(
        await screen.findByRole('button', { name: 'Restore voter' })
      )

      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(patched.map(r => r.body)).toEqual([{ dismissed: false }])
      expect(toast.success).toHaveBeenCalledWith('Voter restored')
    })

    it('reports a refusal and leaves the results as they were', async () => {
      const seen = respond('get', VOTERS, page([ana()]))
      respondError('patch', `${VOTERS}/u-ana`, 403, 'Insufficient permissions')
      const user = userEvent.setup()
      const { onChange } = renderCard()

      await user.click(
        await screen.findByRole('button', { name: 'Dismiss voter' })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Insufficient permissions')
      )
      await settle()
      expect(onChange).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
      expect(seen).toHaveLength(1)
      expect(
        screen.getByRole('button', { name: 'Dismiss voter' })
      ).toBeEnabled()
    })

    it('locks only the voter being updated while the request is in flight', async () => {
      respond('get', VOTERS, page([ana(), anon()]))
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      let requests = 0
      server.use(
        http.patch(`*${VOTERS}/u-ana`, async () => {
          requests += 1
          await gate
          return HttpResponse.json({ ok: true })
        })
      )
      const user = userEvent.setup()
      const { onChange } = renderCard()
      await screen.findByText('ana@lawallet.io')
      const dismissAna = row('ana@lawallet.io').getByRole('button', {
        name: 'Dismiss voter'
      })

      await user.click(dismissAna)

      await waitFor(() => expect(dismissAna).toBeDisabled())
      expect(
        row(truncateNpub(PUBKEY_B)).getByRole('button', {
          name: 'Dismiss voter'
        })
      ).toBeEnabled()
      await user.click(dismissAna)
      release()

      await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(requests).toBe(1)
    })
  })

  describe('paging', () => {
    it('has no pager when every voter fits on one page', async () => {
      respond('get', VOTERS, page([ana()], 10))
      renderCard()
      await screen.findByText('ana@lawallet.io')

      expect(
        screen.queryByRole('navigation', { name: 'Pagination' })
      ).toBeNull()
    })

    it('loads the next page and keeps the ranking continuous', async () => {
      const seen = respond('get', VOTERS, calls =>
        calls.at(-1)?.path.includes('page=2')
          ? page([anon()], 11, 2)
          : page([ana()], 11)
      )
      const user = userEvent.setup()
      renderCard()
      await screen.findByText('ana@lawallet.io')

      await user.click(
        within(
          screen.getByRole('navigation', { name: 'Pagination' })
        ).getByRole('button', { name: '2' })
      )

      const npub = truncateNpub(PUBKEY_B)
      expect(await screen.findByText(npub)).toBeInTheDocument()
      expect(row(npub).getByText('11')).toBeInTheDocument()
      expect(seen.at(-1)?.path).toBe(`${VOTERS}?page=2&pageSize=10`)
    })
  })
})
