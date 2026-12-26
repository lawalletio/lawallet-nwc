import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { truncateNpub } from '@/lib/client/format'

const mocks = vi.hoisted(() => ({
  // One stable object: the page keys its fetch effect on apiClient identity.
  auth: { apiClient: { get: vi.fn() } }
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => mocks.auth
}))

import { badgesPluginClient } from '@/plugins/badges/client'

const { get } = mocks.auth.apiClient
const Page = badgesPluginClient.Page!

const ALICE = 'b'.repeat(64)
const AWARDS = [
  {
    pubkey: ALICE,
    badge: 'founder',
    reason: 'Day one',
    awardedAt: '2026-03-01T10:00:00.000Z'
  },
  {
    pubkey: 'c'.repeat(64),
    badge: 'first-payment',
    awardedAt: '2026-03-02T10:00:00.000Z'
  }
]

const skeleton = () => document.querySelector('[data-slot="skeleton"]')
const EMPTY = /No badges awarded yet/

beforeEach(() => {
  get.mockReset()
})

describe('badges client manifest', () => {
  it('uses the id of the server manifest so the page host can pair them', () => {
    expect(badgesPluginClient.id).toBe('badges')
  })

  it('adds one sidebar entry, open to every role, that leads to its plugin page', () => {
    expect(badgesPluginClient.navItems).toHaveLength(1)
    expect(badgesPluginClient.navItems![0]).toMatchObject({
      title: 'Badges',
      href: '/admin/plugins/badges',
      group: 'platform'
    })
    expect(badgesPluginClient.navItems![0].permission).toBeUndefined()
  })
})

describe('badges page', () => {
  it('shows a placeholder, not the empty state, while the awards load', () => {
    get.mockReturnValue(new Promise(() => {}))

    render(<Page />)

    expect(skeleton()).toBeInTheDocument()
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('reads the awards from the plugin’s own endpoint', () => {
    get.mockReturnValue(new Promise(() => {}))

    render(<Page />)

    expect(get).toHaveBeenCalledExactlyOnceWith('/api/plugins/badges/awards')
  })

  it('shows each award with its badge, its reason and who holds it', async () => {
    get.mockResolvedValue({ awards: AWARDS })

    render(<Page />)

    const founder = (
      await screen.findByRole('heading', { name: 'founder' })
    ).closest('[class*="flex-col"]')!.parentElement!
    expect(within(founder).getByText('Day one')).toBeInTheDocument()
    expect(
      within(founder).getByText(new Date(AWARDS[0].awardedAt).toLocaleString())
    ).toBeInTheDocument()
    expect(within(founder).getByText(truncateNpub(ALICE))).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'first-payment' })
    ).toBeInTheDocument()
    expect(skeleton()).not.toBeInTheDocument()
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
  })

  it('shows an award without a reason as just the badge and its holder', async () => {
    get.mockResolvedValue({ awards: [AWARDS[1]] })

    render(<Page />)

    await screen.findByRole('heading', { name: 'first-payment' })
    expect(screen.queryByText('Day one')).not.toBeInTheDocument()
    expect(screen.queryByText('undefined')).not.toBeInTheDocument()
  })

  it('explains how badges are earned when none was awarded yet', async () => {
    get.mockResolvedValue({ awards: [] })

    render(<Page />)

    expect(await screen.findByText(EMPTY)).toBeInTheDocument()
    expect(skeleton()).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument()
  })

  it('shows the server’s message, and neither a placeholder nor the empty state, when the request fails', async () => {
    get.mockRejectedValue(new Error('Not authorized to view this resource'))

    render(<Page />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Not authorized to view this resource'
    )
    expect(skeleton()).not.toBeInTheDocument()
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
  })

  it('shows a generic failure when the request rejects with something that is not an error', async () => {
    get.mockRejectedValue('offline')

    render(<Page />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed')
  })
})
