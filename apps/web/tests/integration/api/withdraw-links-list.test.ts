import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createWithdrawLinkFixture } from '@/tests/helpers/fixtures'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { withdrawLink: {} }
}))
vi.mock('@/lib/withdraw-links/owner', () => ({
  requireAccountId: vi.fn(async () => 'owner-user')
}))
vi.mock('@/lib/withdraw-links/manage', () => ({ createWithdrawLink: vi.fn() }))
vi.mock('@/lib/withdraw-links/reconcile', () => ({
  reconcilePending: vi.fn(async (links: unknown[]) => links)
}))

import { GET } from '@/app/api/withdraw-links/route'
import { reconcilePending } from '@/lib/withdraw-links/reconcile'

const rows = ['l1', 'l2', 'l3'].map(id =>
  createWithdrawLinkFixture({ id, userId: 'owner-user', status: 'PENDING' })
)

const list = async (query = '') => {
  const res = await GET(createNextRequest(`/api/withdraw-links${query}`))
  return { status: res.status, body: (await res.json()) as any }
}
const findManyArgs = () =>
  vi.mocked(prismaMock.withdrawLink.findMany).mock.calls[0][0]

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue(rows as never)
})

describe('GET /api/withdraw-links paging', () => {
  it('without limit keeps the array of the newest 500, all reconciled', async () => {
    const { status, body } = await list()

    expect(status).toBe(200)
    expect(body.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2', 'l3'])
    expect(findManyArgs()).toEqual({
      where: { userId: 'owner-user' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 500
    })
    expect(reconcilePending).toHaveBeenCalledWith(rows)
  })

  it('with limit returns one page and reconciles only its rows', async () => {
    const { status, body } = await list('?limit=2')

    expect(status).toBe(200)
    expect(body.items.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2'])
    expect(body.nextCursor).toBe('l2')
    expect(findManyArgs()).toMatchObject({
      where: { userId: 'owner-user' },
      take: 3
    })
    expect(findManyArgs()).not.toHaveProperty('cursor')
    // The look-ahead row is read to know there is more, never reconciled.
    expect(reconcilePending).toHaveBeenCalledWith(rows.slice(0, 2))
  })

  it('continues after a cursor that must be the caller’s own row', async () => {
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([
      rows[2]
    ] as never)

    const { body } = await list('?limit=2&cursor=l2')

    expect(body.items.map((l: { id: string }) => l.id)).toEqual(['l3'])
    expect(body.nextCursor).toBeNull()
    expect(findManyArgs()).toMatchObject({
      where: { userId: 'owner-user' },
      cursor: { id: 'l2', userId: 'owner-user' },
      skip: 1
    })
  })

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    const { status } = await list(`?limit=${limit}`)

    expect(status).toBe(400)
    expect(prismaMock.withdrawLink.findMany).not.toHaveBeenCalled()
  })
})
