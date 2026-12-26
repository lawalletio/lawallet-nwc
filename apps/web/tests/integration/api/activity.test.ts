import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'
import { Permission, Role } from '@/lib/auth/permissions'

// What these tests protect: the activity log is the operator's audit trail
// (logins, key exports, payments). Only a caller holding `activity:read` may
// read it, and a page of it must be the filtered, newest-first slice the admin
// UI asked for, walkable to the end without a repeated or skipped entry.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

import { GET } from '@/app/api/activity/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'

interface Entry {
  id: string
  category: string
  level: string
  message: string
  createdAt: Date
}

interface FindManyArgs {
  where?: {
    category?: string
    level?: string
    message?: { contains: string; mode?: 'insensitive' }
  }
  take?: number
  cursor?: { id: string }
  skip?: number
  orderBy?: Array<Partial<Record<'createdAt' | 'id', 'asc' | 'desc'>>>
}

/**
 * An in-memory ActivityLog behind prismaMock, honouring the order, the
 * filters, the cursor and the page size it is asked for, so a test asserts on the page the
 * route answers and not on the query it built.
 */
function activityLog(entries: Entry[]) {
  vi.mocked(prismaMock.activityLog.findMany).mockImplementation((async ({
    where = {},
    take,
    cursor,
    skip = 0,
    orderBy = []
  }: FindManyArgs = {}) => {
    const fold = (text: string) =>
      where.message?.mode === 'insensitive' ? text.toLowerCase() : text
    const needle = fold(where.message?.contains ?? '')
    const matching = [...entries]
      .sort((a, b) => {
        for (const [key, direction] of orderBy.flatMap(Object.entries)) {
          const [x, y] = [a, b].map(e =>
            key === 'createdAt' ? e.createdAt.getTime() : e.id
          )
          if (x !== y) return x < y === (direction === 'asc') ? -1 : 1
        }
        return 0
      })
      .filter(
        e =>
          (!where.category || e.category === where.category) &&
          (!where.level || e.level === where.level) &&
          fold(e.message).includes(needle)
      )
    const start = cursor
      ? matching.findIndex(e => e.id === cursor.id) + skip
      : 0
    return matching.slice(start, take === undefined ? undefined : start + take)
  }) as never)
}

/** `count` entries, `log-001` the oldest. */
function entries(count: number, overrides: Partial<Entry> = {}): Entry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `log-${String(i + 1).padStart(3, '0')}`,
    category: 'SERVER',
    level: 'INFO',
    message: `entry ${i + 1}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    ...overrides
  }))
}

const list = (searchParams: Record<string, string> = {}) =>
  GET(createNextRequest('/api/activity', { searchParams }))

async function page(searchParams: Record<string, string> = {}) {
  const body = (await assertResponse(await list(searchParams), 200)) as {
    items: Array<{ id: string }>
    nextCursor: string | null
  }
  return { ids: body.items.map(item => item.id), nextCursor: body.nextCursor }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
})

const TOKEN = 'ab'.repeat(16)

describe('GET /api/activity content', () => {
  it.each([Role.VIEWER, Role.OPERATOR, Role.ADMIN])(
    'returns entries to %s without credentials',
    async role => {
      vi.mocked(authenticateWithPermission).mockResolvedValue({
        pubkey: 'a'.repeat(64),
        role,
        method: 'jwt'
      })
      vi.mocked(prismaMock.activityLog.findMany).mockResolvedValue([
        {
          id: 'log1',
          event: 'card.rescued',
          message: 'Card card1 rescued',
          createdAt: new Date('2026-12-01T00:00:00Z'),
          metadata: { cardId: 'card1', tokenId: TOKEN, qrKind: 'ONE_TIME' }
        },
        {
          id: 'log2',
          event: 'user.created',
          message: 'User created',
          createdAt: new Date('2026-12-01T00:00:00Z'),
          metadata: null
        }
      ] as any)

      const res = await GET(createNextRequest('/api/activity'))
      const body: any = await assertResponse(res, 200)

      expect(JSON.stringify(body)).not.toContain(TOKEN)
      expect(body.items[0]).toMatchObject({
        id: 'log1',
        createdAt: '2026-12-01T00:00:00.000Z',
        metadata: { cardId: 'card1', qrKind: 'ONE_TIME' }
      })
      expect(body.items[1].metadata).toBeNull()
    }
  )
})

describe('GET /api/activity access', () => {
  it('answers 401 to a caller without a session and reads no activity', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )
    activityLog(entries(3))

    const res = await list()

    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('log-')
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled()
  })

  it('answers 403 to a caller without the activity:read permission and reads no activity', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )
    activityLog(entries(3))

    const res = await list()

    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('log-')
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled()
  })

  it('asks for the activity:read permission, not merely a session', async () => {
    activityLog([])

    await list()

    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.any(Request),
      Permission.ACTIVITY_READ
    )
  })
})

describe('GET /api/activity query validation', () => {
  it.each([
    ['an unknown category', { category: 'PAYMENTS' }],
    ['a lowercase category', { category: 'card' }],
    ['an unknown level', { level: 'DEBUG' }],
    ['a non-numeric limit', { limit: 'ten' }],
    ['a negative limit', { limit: '-5' }],
    ['a fractional limit', { limit: '2.5' }],
    ['a blank search', { q: '   ' }],
    ['a search longer than 200 characters', { q: 'x'.repeat(201) }]
  ])('answers 400 to %s and reads no activity', async (_label, query) => {
    activityLog(entries(3))

    const res = await list(query)

    expect(res.status).toBe(400)
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled()
  })
})

describe('GET /api/activity pagination', () => {
  it('returns the newest 20 entries by default with a cursor to the rest', async () => {
    activityLog(entries(25))

    const { ids, nextCursor } = await page()

    expect(ids).toHaveLength(20)
    expect(ids[0]).toBe('log-025')
    expect(ids[19]).toBe('log-006')
    expect(nextCursor).toBe('log-006')
  })

  it('answers a null cursor when everything fits in the page', async () => {
    activityLog(entries(3))

    expect(await page()).toEqual({
      ids: ['log-003', 'log-002', 'log-001'],
      nextCursor: null
    })
  })

  it('answers a null cursor when the log holds exactly one page', async () => {
    activityLog(entries(2))

    const { ids, nextCursor } = await page({ limit: '2' })

    expect(ids).toEqual(['log-002', 'log-001'])
    expect(nextCursor).toBeNull()
  })

  it('answers an empty page for an empty log', async () => {
    activityLog([])

    expect(await page()).toEqual({ ids: [], nextCursor: null })
  })

  it('walks every entry exactly once when the cursor is followed to the end', async () => {
    activityLog(entries(5))

    const seen: string[] = []
    let cursor: string | null = null
    do {
      const result = await page({
        limit: '2',
        ...(cursor ? { cursor } : {})
      })
      seen.push(...result.ids)
      cursor = result.nextCursor
    } while (cursor)

    expect(seen).toEqual([
      'log-005',
      'log-004',
      'log-003',
      'log-002',
      'log-001'
    ])
  })

  it('breaks a tie on the timestamp by id so same-instant entries keep one order', async () => {
    const sameInstant = entries(3, {
      createdAt: new Date(Date.UTC(2026, 0, 1))
    })
    activityLog(sameInstant)

    const first = await page({ limit: '2' })
    const second = await page({ limit: '2', cursor: first.nextCursor! })

    expect([...first.ids, ...second.ids]).toEqual([
      'log-003',
      'log-002',
      'log-001'
    ])
  })

  it('caps a page at 100 entries however many are asked for', async () => {
    activityLog(entries(150))

    const { ids, nextCursor } = await page({ limit: '5000' })

    expect(ids).toHaveLength(100)
    expect(nextCursor).toBe(ids[99])
  })

  it('answers one entry for limit=0 instead of an empty page', async () => {
    activityLog(entries(3))

    const { ids, nextCursor } = await page({ limit: '0' })

    expect(ids).toEqual(['log-003'])
    expect(nextCursor).toBe('log-003')
  })
})

describe('GET /api/activity filters', () => {
  const mixed: Entry[] = [
    {
      id: 'card-error',
      category: 'CARD',
      level: 'ERROR',
      message: 'Card payment FAILED for alice',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 4))
    },
    {
      id: 'card-info',
      category: 'CARD',
      level: 'INFO',
      message: 'Card paired',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 3))
    },
    {
      id: 'user-warn',
      category: 'USER',
      level: 'WARN',
      message: 'nsec exported',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 2))
    },
    {
      id: 'invoice-error',
      category: 'INVOICE',
      level: 'ERROR',
      message: 'Invoice generation failed',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 1))
    }
  ]

  beforeEach(() => activityLog(mixed))

  it('returns only the entries of the requested category', async () => {
    expect((await page({ category: 'CARD' })).ids).toEqual([
      'card-error',
      'card-info'
    ])
  })

  it('returns only the entries of the requested level', async () => {
    expect((await page({ level: 'ERROR' })).ids).toEqual([
      'card-error',
      'invoice-error'
    ])
  })

  it('matches the search against the message whatever the letter case', async () => {
    expect((await page({ q: 'failed' })).ids).toEqual([
      'card-error',
      'invoice-error'
    ])
  })

  it('ignores the blanks around a search term', async () => {
    expect((await page({ q: '  nsec  ' })).ids).toEqual(['user-warn'])
  })

  it('narrows by category, level and search together', async () => {
    expect(
      (await page({ category: 'CARD', level: 'ERROR', q: 'alice' })).ids
    ).toEqual(['card-error'])
  })

  it('answers an empty page when nothing matches', async () => {
    expect(await page({ category: 'NWC' })).toEqual({
      ids: [],
      nextCursor: null
    })
  })

  it('pages within the filtered entries only', async () => {
    const first = await page({ level: 'ERROR', limit: '1' })
    const second = await page({
      level: 'ERROR',
      limit: '1',
      cursor: first.nextCursor!
    })

    expect(first).toEqual({ ids: ['card-error'], nextCursor: 'card-error' })
    expect(second).toEqual({ ids: ['invoice-error'], nextCursor: null })
  })
})
