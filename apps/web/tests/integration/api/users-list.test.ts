import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

import { GET } from '@/app/api/users/route'

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/users', () => {
  it('selects only the columns the list renders and keeps the row shape', async () => {
    const createdAt = new Date('2026-01-02T03:04:05.000Z')
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([
      {
        id: 'u1',
        pubkey: 'pk1',
        role: 'USER',
        createdAt,
        lightningAddresses: [{ username: 'alice' }],
        _count: { lightningAddresses: 2, remoteWallets: 1 }
      },
      {
        id: 'u2',
        pubkey: 'pk2',
        role: 'ADMIN',
        createdAt,
        lightningAddresses: [],
        _count: { lightningAddresses: 0, remoteWallets: 0 }
      }
    ] as any)

    const res = await GET(createNextRequest('/api/users'))
    const body = await assertResponse(res, 200)

    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.include).toBeUndefined()
    expect(Object.keys(args.select)).toEqual([
      'id',
      'pubkey',
      'role',
      'createdAt',
      'lightningAddresses',
      '_count'
    ])
    expect(body).toEqual([
      {
        id: 'u1',
        pubkey: 'pk1',
        role: 'USER',
        createdAt: createdAt.toISOString(),
        primaryAddress: 'alice',
        addressCount: 2,
        hasNwc: true
      },
      {
        id: 'u2',
        pubkey: 'pk2',
        role: 'ADMIN',
        createdAt: createdAt.toISOString(),
        primaryAddress: null,
        addressCount: 0,
        hasNwc: false
      }
    ])
  })

  const CREATED_AT = new Date('2026-01-02T03:04:05.000Z')
  const cursorAt = (id: string) =>
    Buffer.from(
      JSON.stringify(['users', CREATED_AT.toISOString(), id])
    ).toString('base64url')

  function row(id: string) {
    return {
      id,
      pubkey: `pk-${id}`,
      role: 'USER',
      createdAt: CREATED_AT,
      lightningAddresses: [],
      _count: { lightningAddresses: 0, remoteWallets: 0 }
    }
  }

  it('answers the whole list, unbounded, when no limit is sent', async () => {
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([
      row('u1'),
      row('u2')
    ] as any)

    const body = (await assertResponse(
      await GET(createNextRequest('/api/users')),
      200
    )) as { id: string }[]

    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.take).toBeUndefined()
    expect(args.where).toEqual({})
    expect(body.map(u => u.id)).toEqual(['u1', 'u2'])
  })

  it('answers one page and the cursor of the next when a limit is sent', async () => {
    // One row more than asked for: the proof that another page exists.
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([
      row('u1'),
      row('u2'),
      row('u3')
    ] as any)

    const body = (await assertResponse(
      await GET(createNextRequest('/api/users?limit=2')),
      200
    )) as { items: { id: string }[]; nextCursor: string | null }

    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.take).toBe(3)
    expect(args.where).toEqual({})
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    expect(body.items.map(u => u.id)).toEqual(['u1', 'u2'])
    expect(body.nextCursor).toBe(cursorAt('u2'))
  })

  it('continues after the cursor and ends with a null cursor', async () => {
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([row('u3')] as any)

    const body = await assertResponse(
      await GET(
        createNextRequest(`/api/users?limit=2&q=ali&cursor=${cursorAt('u2')}`)
      ),
      200
    )

    // The position is a predicate on the sort key, next to the search: the
    // cursor row is never looked up, so it may be gone or no longer match.
    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.cursor).toBeUndefined()
    expect(args.skip).toBeUndefined()
    expect(args.where.AND).toHaveLength(2)
    expect(args.where.AND[0].OR).toHaveLength(2)
    expect(args.where.AND[1]).toEqual({
      AND: [
        { createdAt: { lte: CREATED_AT } },
        {
          OR: [
            { AND: [{ createdAt: { lt: CREATED_AT } }] },
            { AND: [{ createdAt: CREATED_AT }, { id: { lt: 'u2' } }] }
          ]
        }
      ]
    })
    expect(body).toEqual({
      items: [expect.objectContaining({ id: 'u3' })],
      nextCursor: null
    })
  })

  it('searches pubkey and primary address on the server', async () => {
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await GET(createNextRequest('/api/users?limit=10&q=%20Ali%20')),
      200
    )

    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.where).toEqual({
      OR: [
        { pubkey: { contains: 'Ali', mode: 'insensitive' } },
        {
          lightningAddresses: {
            some: {
              isPrimary: true,
              username: { contains: 'Ali', mode: 'insensitive' }
            }
          }
        }
      ]
    })
  })

  it('matches the search text literally, not as a LIKE pattern', async () => {
    vi.mocked(prismaMock.user.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await GET(createNextRequest('/api/users?q=bob_1%25%5C')),
      200
    )

    const args = vi.mocked(prismaMock.user.findMany).mock.calls[0][0] as any
    expect(args.where.OR[0].pubkey.contains).toBe('bob\\_1\\%\\\\')
  })

  it.each([
    ['a cursor that is not one of ours', 'limit=2&cursor=u2'],
    [
      'a cursor of another list',
      `limit=2&cursor=${Buffer.from(JSON.stringify(['cards', CREATED_AT.toISOString(), 'u2'])).toString('base64url')}`
    ],
    [
      'a cursor dated before any timestamp the database holds',
      `limit=2&cursor=${Buffer.from(JSON.stringify(['users', '0000-01-01T00:00:00.000Z', 'u2'])).toString('base64url')}`
    ],
    ['a cursor without a limit', `cursor=${cursorAt('u2')}`],
    ['a NUL byte in the search', 'q=ali%00ce']
  ])('answers 400 to %s', async (_, query) => {
    await assertResponse(
      await GET(createNextRequest(`/api/users?${query}`)),
      400
    )
    expect(prismaMock.user.findMany).not.toHaveBeenCalled()
  })

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    await assertResponse(
      await GET(createNextRequest(`/api/users?limit=${limit}`)),
      400
    )
    expect(prismaMock.user.findMany).not.toHaveBeenCalled()
  })
})
