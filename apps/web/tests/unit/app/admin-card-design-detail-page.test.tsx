import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { resetPage, signInAs } from '@/tests/helpers/admin-page'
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
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null, loading: false })
}))

import CardDesignDetailPage from '@/app/admin/card-designs/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { truncateNpub } from '@/lib/client/format'
import { Permission, Role } from '@/lib/auth/permissions'

const ID = 'design-1'
const DESIGNS = '/api/card-designs/list'
const CARDS = '/api/cards'
const PUBKEY =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'

function design(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    description: 'Halving edition',
    imageUrl: 'https://img.example/halving.png',
    createdAt: '2026-09-01T00:00:00.000Z',
    ...overrides
  }
}

function card(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    design: design(),
    ntag424: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    ...overrides
  }
}

const OTHER_DESIGN = design({ id: 'design-2', description: 'Plain' })

async function renderPage(id = ID) {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <CardDesignDetailPage {...createParamsPromise({ id })} />
      </Suspense>
    )
  })
}

const stat = (name: string) => within(screen.getByRole('group', { name }))
const rowOf = (cardId: string) =>
  within(
    screen.getByRole('link', { name: cardId }).closest('tr') as HTMLElement
  )

beforeEach(() => {
  clearApiCache()
  resetPage()
})

describe('/admin/card-designs/[id]', () => {
  describe('who may see it', () => {
    it('tells a role without card_designs:read it has no permission and requests neither designs nor cards', async () => {
      signInAs(Role.USER)
      const designs = respond('get', DESIGNS, [design()])
      const cards = respond('get', CARDS, [card('card-a')])
      await renderPage()

      expect(
        screen.getByText("You don't have permission to view card designs.")
      ).toBeInTheDocument()
      expect(screen.queryByText('Card instances')).toBeNull()
      await settle()
      expect(designs).toHaveLength(0)
      expect(cards).toHaveLength(0)
    })

    it('shows the design but not its cards to a role that may read designs only', async () => {
      signInAs(Role.VIEWER, {
        isAuthorized: permission => permission === Permission.CARD_DESIGNS_READ
      })
      respond('get', DESIGNS, [design()])
      const cards = respond('get', CARDS, [card('card-a')])
      await renderPage()

      expect(
        await screen.findByRole('heading', { name: 'Halving edition' })
      ).toBeInTheDocument()
      expect(
        screen.getByText("You don't have permission to view card instances.")
      ).toBeInTheDocument()
      expect(screen.queryByRole('group', { name: 'Instances' })).toBeNull()
      await settle()
      expect(cards).toHaveLength(0)
    })
  })

  describe('loading the design', () => {
    it('says the design was not found for an id that does not exist, instead of an empty design', async () => {
      respond('get', DESIGNS, [OTHER_DESIGN])
      respond('get', CARDS, [])
      await renderPage('ghost')

      expect(await screen.findByText('Design not found')).toBeInTheDocument()
      expect(screen.queryByText('Card instances')).toBeNull()
      expect(screen.queryByText('Design ID')).toBeNull()
    })

    it('shows an error with a retry when the designs fail to load, not "Design not found"', async () => {
      respondError('get', DESIGNS, 500, 'database unavailable')
      respond('get', CARDS, [])
      await renderPage()

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.queryByText('Design not found')).toBeNull()

      respond('get', DESIGNS, [design()])
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(
        await screen.findByRole('heading', { name: 'Halving edition' })
      ).toBeInTheDocument()
    })

    it('shows the design with its id and whether it is archived', async () => {
      respond('get', DESIGNS, [
        OTHER_DESIGN,
        design({ archivedAt: '2026-10-05T00:00:00.000Z' })
      ])
      respond('get', CARDS, [])
      await renderPage()

      expect(
        await screen.findByRole('heading', { name: 'Halving edition' })
      ).toBeInTheDocument()
      expect(screen.getByText(ID)).toBeInTheDocument()
      expect(screen.getByText('Archived')).toBeInTheDocument()
      expect(
        screen.getByRole('img', { name: 'Halving edition' })
      ).toHaveAttribute('src', 'https://img.example/halving.png')
    })

    it('calls a design without a name untitled and an unarchived one active', async () => {
      respond('get', DESIGNS, [design({ description: null, imageUrl: null })])
      respond('get', CARDS, [])
      await renderPage()

      expect(
        await screen.findByRole('heading', { name: 'Untitled' })
      ).toBeInTheDocument()
      expect(screen.getByText('Active')).toBeInTheDocument()
      expect(screen.getByText('No image')).toBeInTheDocument()
    })
  })

  describe('the cards printed with it', () => {
    it('counts and lists only the cards of this design, with their state and holder', async () => {
      respond('get', DESIGNS, [design(), OTHER_DESIGN])
      respond('get', CARDS, [
        card('card-paired', {
          pubkey: PUBKEY,
          username: 'satoshi',
          ntag424: { cid: '04AA', ctr: 3, createdAt: '2026-10-01' }
        }),
        card('card-anon', { pubkey: PUBKEY }),
        card('card-blocked', { blocked: true, pubkey: PUBKEY }),
        card('card-fresh', {
          ntag424: { cid: '04BB', ctr: 0, createdAt: '2026-10-01' }
        }),
        card('card-elsewhere', { design: OTHER_DESIGN, pubkey: PUBKEY }),
        card('card-bare', { design: null })
      ])
      await renderPage()

      expect(
        await screen.findByRole('link', { name: 'card-paired' })
      ).toHaveAttribute('href', '/admin/cards/card-paired')
      expect(stat('Instances').getByText('4')).toBeInTheDocument()
      expect(stat('Paired').getByText('3')).toBeInTheDocument()
      expect(stat('Used').getByText('1')).toBeInTheDocument()

      expect(rowOf('card-paired').getByText('Paired')).toBeInTheDocument()
      expect(rowOf('card-paired').getByText('Used')).toBeInTheDocument()
      expect(rowOf('card-paired').getByText('satoshi')).toBeInTheDocument()
      expect(
        rowOf('card-anon').getByText(truncateNpub(PUBKEY))
      ).toBeInTheDocument()
      expect(rowOf('card-blocked').getByText('Blocked')).toBeInTheDocument()
      expect(rowOf('card-blocked').queryByText('Paired')).toBeNull()
      expect(rowOf('card-fresh').getByText('Unpaired')).toBeInTheDocument()
      expect(rowOf('card-fresh').queryByText('Used')).toBeNull()
      expect(rowOf('card-fresh').getByText('—')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'card-elsewhere' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'card-bare' })).toBeNull()
    })

    it('shows an error with a retry when the cards fail to load, not zero cards', async () => {
      respond('get', DESIGNS, [design()])
      respondError('get', CARDS, 500, 'database unavailable')
      await renderPage()

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(
        screen.getByRole('heading', { name: 'Halving edition' })
      ).toBeInTheDocument()
      expect(screen.queryByText('No cards use this design yet.')).toBeNull()
      expect(screen.queryByRole('group', { name: 'Instances' })).toBeNull()

      respond('get', CARDS, [card('card-a')])
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(
        await screen.findByRole('link', { name: 'card-a' })
      ).toBeInTheDocument()
    })

    it('says no card uses the design yet when none does', async () => {
      respond('get', DESIGNS, [design()])
      respond('get', CARDS, [card('card-elsewhere', { design: OTHER_DESIGN })])
      await renderPage()

      expect(
        await screen.findByText('No cards use this design yet.')
      ).toBeInTheDocument()
      expect(stat('Instances').getByText('0')).toBeInTheDocument()
    })
  })
})
