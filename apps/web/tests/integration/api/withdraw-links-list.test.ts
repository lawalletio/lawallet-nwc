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
vi.mock('@/lib/auth/account', () => ({
  requireUserId: vi.fn(async () => 'owner-user')
}))
vi.mock('@/lib/withdraw-links/manage', () => ({ createWithdrawLink: vi.fn() }))
vi.mock('@/lib/withdraw-links/reconcile', () => ({
  reconcilePending: vi.fn(async (links: unknown[]) => links)
}))

import { GET } from '@/app/api/withdraw-links/route'
import { reconcilePending } from '@/lib/withdraw-links/reconcile'

const CREATED_AT = new Date('2026-01-02T03:04:05.000Z')
const rows = ['l1', 'l2', 'l3'].map(id =>
  createWithdrawLinkFixture({
    id,
    userId: 'owner-user',
    status: 'PENDING',
    createdAt: CREATED_AT
  })
)
const cursorAt = (id: string, list = 'withdraw-links') =>
  Buffer.from(JSON.stringify([list, CREATED_AT.toISOString(), id])).toString(
    'base64url'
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
  it('without limit keeps the array of the newest 500; up to five pending claims per request are reconciled', async () => {
    const { status, body } = await list()

    expect(status).toBe(200)
    expect(body.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2', 'l3'])
    expect(findManyArgs()).toEqual({
      where: { userId: 'owner-user' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 500
    })
    // `reconcilePending` gets every row and picks at most five of them.
    expect(reconcilePending).toHaveBeenCalledWith(rows)
  })

  it('with limit returns one page; the claims to reconcile are taken from its rows only', async () => {
    const { status, body } = await list('?limit=2')

    expect(status).toBe(200)
    expect(body.items.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2'])
    expect(body.nextCursor).toBe(cursorAt('l2'))
    expect(findManyArgs()).toEqual({
      where: { userId: 'owner-user' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 3
    })
    // The look-ahead row is read to know there is more, never reconciled. Of
    // the page's rows, up to five pending claims per request are reconciled.
    expect(reconcilePending).toHaveBeenCalledWith(rows.slice(0, 2))
  })

  it('continues after a cursor, inside the caller’s own rows only', async () => {
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([
      rows[2]
    ] as never)

    const { body } = await list(`?limit=2&cursor=${cursorAt('l2')}`)

    expect(body.items.map((l: { id: string }) => l.id)).toEqual(['l3'])
    expect(body.nextCursor).toBeNull()
    // The position is a predicate on the sort key ANDed with the owner
    // filter: the cursor row is never looked up, and never widens the list.
    expect(findManyArgs()).toEqual({
      where: {
        AND: [
          { userId: 'owner-user' },
          {
            AND: [
              { createdAt: { lte: CREATED_AT } },
              {
                OR: [
                  { AND: [{ createdAt: { lt: CREATED_AT } }] },
                  { AND: [{ createdAt: CREATED_AT }, { id: { lt: 'l2' } }] }
                ]
              }
            ]
          }
        ]
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 3
    })
  })

  it.each([
    ['without a limit', `?cursor=${cursorAt('l2')}`],
    ['that is not one', '?limit=2&cursor=l2'],
    ['from another list', `?limit=2&cursor=${cursorAt('l2', 'vouchers')}`]
  ])('rejects a cursor %s', async (_, query) => {
    const { status } = await list(query)

    expect(status).toBe(400)
    expect(prismaMock.withdrawLink.findMany).not.toHaveBeenCalled()
  })

  it('takes a cursor as long as the shared page schema allows', async () => {
    // A sort key is longer than an id: the cap is 512, not an id's 100.
    const { status } = await list(
      `?limit=2&cursor=${cursorAt('x'.repeat(200))}`
    )

    expect(status).toBe(200)
  })

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    const { status } = await list(`?limit=${limit}`)

    expect(status).toBe(400)
    expect(prismaMock.withdrawLink.findMany).not.toHaveBeenCalled()
  })
})
