import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { public: {}, sensitive: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn(),
  requireUserId: vi.fn()
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))
vi.mock('@/lib/vouchers/status', () => ({ fetchVoucherStatus: vi.fn() }))

import { GET as ListGet } from '@/app/api/wallet/vouchers/route'
import {
  GET as DetailGet,
  DELETE as DetailDelete
} from '@/app/api/wallet/vouchers/[id]/route'
import { POST as Refresh } from '@/app/api/wallet/vouchers/[id]/refresh/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { requireUserId, resolveAccountByPubkey } from '@/lib/auth/account'
import { fetchVoucherStatus } from '@/lib/vouchers/status'
import { eventBus } from '@/lib/events/event-bus'

const pubkey = 'a'.repeat(64)

function mockAuth() {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as any,
    method: 'jwt'
  })
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)
  vi.mocked(requireUserId).mockResolvedValue('user-1')
}

function voucherRow(overrides: Partial<any> = {}) {
  return {
    id: 'voucher-1',
    nonce: 'hcLPDzERvvHzS4Vn0OLbAQ',
    couponId: null,
    name: '20% off',
    description: null,
    imageUrl: null,
    merchantPubkey: 'c'.repeat(64),
    servicePubkey: 'd'.repeat(64),
    claimUrl: 'https://merchant.example.com/api/coupons/claim',
    mintUrl: null,
    metadata: null,
    voucherEvent: null,
    status: 'MINTED',
    expiresAt: null,
    claimedAt: null,
    statusCheckedAt: null,
    depositedBy: 'd'.repeat(64),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  }
}

// `createParamsPromise` returns the whole route context, not just the promise.
const ctx = () => createParamsPromise({ id: 'voucher-1' })

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/wallet/vouchers', () => {
  it('returns only the caller’s vouchers', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findMany).mockResolvedValue([
      voucherRow()
    ] as any)

    const response = await ListGet(
      createNextRequest('http://localhost:3000/api/wallet/vouchers')
    )
    const data = await assertResponse(response, 200)

    expect(data).toHaveLength(1)
    expect(
      vi.mocked(prismaMock.voucher.findMany).mock.calls[0][0]
    ).toMatchObject({ where: { userId: 'user-1' } })
  })

  it('passes a status filter through', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findMany).mockResolvedValue([] as any)

    await ListGet(
      createNextRequest(
        'http://localhost:3000/api/wallet/vouchers?status=CLAIMED'
      )
    )

    expect(
      vi.mocked(prismaMock.voucher.findMany).mock.calls[0][0]
    ).toMatchObject({ where: { userId: 'user-1', status: 'CLAIMED' } })
  })
})

describe('GET /api/wallet/vouchers paging', () => {
  const CREATED_AT = new Date('2026-07-21T00:00:00.000Z')
  const rows = ['v1', 'v2', 'v3'].map(id =>
    voucherRow({ id, createdAt: CREATED_AT })
  )
  const cursorAt = (id: string, list = 'vouchers') =>
    Buffer.from(JSON.stringify([list, CREATED_AT.toISOString(), id])).toString(
      'base64url'
    )
  const list = (query: string) =>
    ListGet(createNextRequest(`/api/wallet/vouchers${query}`))
  const findManyArgs = () =>
    vi.mocked(prismaMock.voucher.findMany).mock.calls[0][0]

  beforeEach(() => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findMany).mockResolvedValue(rows as any)
  })

  it('without limit keeps the unbounded array', async () => {
    const body = (await assertResponse(await list(''), 200)) as any[]

    expect(body.map(v => v.id)).toEqual(['v1', 'v2', 'v3'])
    expect(findManyArgs()).toMatchObject({
      where: { userId: 'user-1' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    })
    expect(findManyArgs()?.take).toBeUndefined()
    expect(findManyArgs()).not.toHaveProperty('cursor')
  })

  it('with limit returns one page and the cursor of the next', async () => {
    const body = (await assertResponse(
      await list('?limit=2&status=MINTED'),
      200
    )) as any

    expect(body.items.map((v: any) => v.id)).toEqual(['v1', 'v2'])
    expect(body.nextCursor).toBe(cursorAt('v2'))
    expect(findManyArgs()).toMatchObject({
      where: { userId: 'user-1', status: 'MINTED' },
      take: 3
    })
  })

  it('continues after a cursor, inside the caller’s own filtered rows only', async () => {
    vi.mocked(prismaMock.voucher.findMany).mockResolvedValue([rows[2]] as any)

    const body = (await assertResponse(
      await list(`?limit=2&status=MINTED&cursor=${cursorAt('v2')}`),
      200
    )) as any

    expect(body).toMatchObject({ items: [{ id: 'v3' }], nextCursor: null })
    // The position is a predicate on the sort key ANDed with the owner and
    // status filter: the cursor row is never looked up.
    expect(findManyArgs()).not.toHaveProperty('cursor')
    expect(findManyArgs()).not.toHaveProperty('skip')
    expect(findManyArgs()?.where).toEqual({
      AND: [
        { userId: 'user-1', status: 'MINTED' },
        {
          AND: [
            { createdAt: { lte: CREATED_AT } },
            {
              OR: [
                { AND: [{ createdAt: { lt: CREATED_AT } }] },
                { AND: [{ createdAt: CREATED_AT }, { id: { lt: 'v2' } }] }
              ]
            }
          ]
        }
      ]
    })
  })

  it.each([
    ['without a limit', `?cursor=${cursorAt('v2')}`],
    ['that is not one', '?limit=2&cursor=v2'],
    ['from another list', `?limit=2&cursor=${cursorAt('v2', 'withdraw-links')}`]
  ])('rejects a cursor %s', async (_, query) => {
    await assertResponse(await list(query), 400)
    expect(prismaMock.voucher.findMany).not.toHaveBeenCalled()
  })

  it('takes a cursor as long as the shared page schema allows', async () => {
    // A sort key is longer than an id: the cap is 512, not an id's 100.
    await assertResponse(
      await list(`?limit=2&cursor=${cursorAt('x'.repeat(200))}`),
      200
    )
  })

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    await assertResponse(await list(`?limit=${limit}`), 400)
    expect(prismaMock.voucher.findMany).not.toHaveBeenCalled()
  })
})

describe('GET /api/wallet/vouchers/[id]', () => {
  it('returns a voucher the caller owns', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow() as any
    )

    const response = await DetailGet(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/voucher-1'),
      ctx()
    )
    const data = (await assertResponse(response, 200)) as any
    expect(data.id).toBe('voucher-1')
  })

  it('404s rather than 403s for somebody else’s voucher, so ids can’t be probed', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(null)

    const response = await DetailGet(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/voucher-1'),
      ctx()
    )
    expect(response.status).toBe(404)
  })
})

describe('POST /api/wallet/vouchers/[id]/refresh — races', () => {
  it('reports the winner rather than overwriting a concurrent change', async () => {
    // The row was CLAIMED by another request while we were on the network.
    // A delayed `minted` answer must not resurrect it.
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow() as any
    )
    vi.mocked(fetchVoucherStatus).mockResolvedValue({
      status: 'MINTED',
      claimedAt: null,
      expiresAt: null
    })
    vi.mocked(prismaMock.voucher.updateMany).mockResolvedValue({
      count: 0
    } as any)
    vi.mocked(prismaMock.voucher.findUnique).mockResolvedValue(
      voucherRow({ status: 'CLAIMED' }) as any
    )

    const response = await Refresh(
      createNextRequest(
        'http://localhost:3000/api/wallet/vouchers/voucher-1/refresh',
        { method: 'POST' }
      ),
      ctx()
    )
    const data = (await assertResponse(response, 200)) as any

    expect(data.voucher.status).toBe('CLAIMED')
    expect(data.checked).toBe(false)
  })
})

describe('DELETE /api/wallet/vouchers/[id]', () => {
  it('removes the caller’s own voucher', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow() as any
    )
    vi.mocked(prismaMock.voucher.deleteMany).mockResolvedValue({ count: 1 })

    const response = await DetailDelete(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/voucher-1', {
        method: 'DELETE'
      }),
      ctx()
    )
    await expect(assertResponse(response, 200)).resolves.toEqual({
      deleted: true
    })
  })

  it('refuses while the voucher is being sent', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow({ status: 'TRANSFER_PENDING' }) as any
    )
    vi.mocked(prismaMock.voucher.deleteMany).mockResolvedValue({ count: 0 })

    const response = await DetailDelete(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/voucher-1', {
        method: 'DELETE'
      }),
      ctx()
    )
    expect(response.status).toBe(409)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})

describe('POST /api/wallet/vouchers/[id]/refresh', () => {
  function refreshRequest() {
    return createNextRequest(
      'http://localhost:3000/api/wallet/vouchers/voucher-1/refresh',
      { method: 'POST' }
    )
  }

  it('persists a claimed status reported by the service', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow() as any
    )
    const claimedAt = new Date('2026-02-01T10:00:00Z')
    vi.mocked(fetchVoucherStatus).mockResolvedValue({
      status: 'CLAIMED',
      claimedAt,
      expiresAt: null
    })
    vi.mocked(prismaMock.voucher.updateMany).mockResolvedValue({
      count: 1
    } as any)
    vi.mocked(prismaMock.voucher.findUnique).mockResolvedValue(
      voucherRow({ status: 'CLAIMED', claimedAt }) as any
    )

    const response = await Refresh(refreshRequest(), ctx())
    const data = (await assertResponse(response, 200)) as any

    expect(data.checked).toBe(true)
    expect(data.voucher.status).toBe('CLAIMED')
    const write = vi.mocked(prismaMock.voucher.updateMany).mock
      .calls[0][0] as any
    expect(write.data).toMatchObject({ status: 'CLAIMED', claimedAt })
    // Compare-and-set: conditioned on the status we polled against, so a
    // concurrent claim or send cannot be silently overwritten.
    expect(write.where).toMatchObject({ status: 'MINTED' })
  })

  it('does not poll a voucher that is already terminal', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow({ status: 'CLAIMED' }) as any
    )

    const response = await Refresh(refreshRequest(), ctx())
    const data = (await assertResponse(response, 200)) as any

    expect(data.checked).toBe(false)
    expect(fetchVoucherStatus).not.toHaveBeenCalled()
    expect(prismaMock.voucher.update).not.toHaveBeenCalled()
  })

  it('skips a poll that is still inside the cooldown', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow({ statusCheckedAt: new Date() }) as any
    )

    const response = await Refresh(refreshRequest(), ctx())
    const data = (await assertResponse(response, 200)) as any

    expect(data.checked).toBe(false)
    expect(fetchVoucherStatus).not.toHaveBeenCalled()
  })

  it('waits longer for a voucher that is being sent', async () => {
    // Past the 30 s cooldown, but the recipient's swap may still land.
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow({
        status: 'TRANSFER_PENDING',
        statusCheckedAt: new Date(Date.now() - 60_000)
      }) as any
    )

    const data = (await assertResponse(
      await Refresh(refreshRequest(), ctx()),
      200
    )) as any

    expect(data.checked).toBe(false)
    expect(data.voucher.status).toBe('TRANSFER_PENDING')
    expect(fetchVoucherStatus).not.toHaveBeenCalled()
  })

  it('polls again once the cooldown has elapsed', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(
      voucherRow({ statusCheckedAt: new Date(Date.now() - 120_000) }) as any
    )
    vi.mocked(fetchVoucherStatus).mockResolvedValue({
      status: 'MINTED',
      claimedAt: null,
      expiresAt: null
    })
    vi.mocked(prismaMock.voucher.updateMany).mockResolvedValue({
      count: 1
    } as any)
    vi.mocked(prismaMock.voucher.findUnique).mockResolvedValue(
      voucherRow() as any
    )

    const response = await Refresh(refreshRequest(), ctx())
    const data = (await assertResponse(response, 200)) as any

    expect(data.checked).toBe(true)
    expect(fetchVoucherStatus).toHaveBeenCalledOnce()
  })

  it('404s for a voucher the caller does not own', async () => {
    mockAuth()
    vi.mocked(prismaMock.voucher.findFirst).mockResolvedValue(null)

    const response = await Refresh(refreshRequest(), ctx())
    expect(response.status).toBe(404)
    expect(fetchVoucherStatus).not.toHaveBeenCalled()
  })
})
