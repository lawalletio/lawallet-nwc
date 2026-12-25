import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthenticationError } from '@/types/server/errors'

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

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn()
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {
    CARD_STATUS_UPDATED: 'card.status_updated',
    CARD_WALLET_BOUND: 'card.wallet_bound',
    CARD_WALLET_UNBOUND: 'card.wallet_unbound',
    CARD_MASTER_SET: 'card.master_set',
    CARD_MASTER_CLEARED: 'card.master_cleared',
    NWC_ASSIGNED_TO_CARD: 'nwc.assigned_to_card'
  },
  logActivity: { fireAndForget: vi.fn() }
}))

import { GET as ListGet } from '@/app/api/wallet/cards/route'
import { PATCH as UpdateCard } from '@/app/api/wallet/cards/[id]/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { logActivity } from '@/lib/activity-log'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const mockPubkey = 'a'.repeat(64)

function mockAuth(pubkey = mockPubkey) {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as any,
    method: 'jwt'
  })
}

function makeCardRow(overrides: Partial<any> = {}) {
  return {
    id: 'card-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    title: 'My Card',
    lastUsedAt: null,
    username: null,
    otc: null,
    remoteWalletId: null,
    kind: 'SIMPLE',
    blockedAt: null,
    disabledAt: null,
    design: {
      id: 'design-1',
      imageUrl: 'https://x/i.png',
      description: 'Design',
      createdAt: new Date('2026-01-01T00:00:00Z')
    },
    // No NTAG424 keys are ever selected by this endpoint.
    ntag424: {
      cid: 'CID',
      ctr: 3,
      createdAt: new Date('2026-01-01T00:00:00Z')
    },
    ...overrides
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/wallet/cards', () => {
  it("returns only the caller's own cards, scoped by their userId", async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey,
      remoteWallets: [{ id: 'wallet-default' }],
      // Identity resolves from the owner's primary lightning address, NOT
      // the dead Card.username column.
      lightningAddresses: [{ username: 'alice' }]
    } as any)
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([
      makeCardRow()
    ] as any)

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)
    const body: any = await assertResponse(res, 200)

    // The query is filtered to the authenticated user's own cards.
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pubkey: mockPubkey } })
    )
    expect(prismaMock.card.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } })
    )

    expect(Array.isArray(body)).toBe(true)
    expect(body).toHaveLength(1)
    expect(body[0]).toMatchObject({
      id: 'card-1',
      pubkey: mockPubkey,
      // Resolved from the owner's primary lightning address via userId.
      username: 'alice',
      remoteWalletId: null,
      defaultRemoteWalletId: 'wallet-default',
      kind: 'SIMPLE',
      blocked: false,
      disabled: false
    })
  })

  it('never leaks NTAG424 keys in the response', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([
      makeCardRow()
    ] as any)

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)
    const body: any = await assertResponse(res, 200)

    // The select asks only for cid/ctr/createdAt — the AES keys must not appear.
    for (const k of ['k0', 'k1', 'k2', 'k3', 'k4']) {
      expect(body[0].ntag424).not.toHaveProperty(k)
    }
    expect(body[0].ntag424).toMatchObject({ cid: 'CID', ctr: 3 })
  })

  it('returns an empty array when the user owns no cards', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([] as any)

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toEqual([])
  })

  it('404s when the authenticated pubkey has no user record', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)

    expect(res.status).toBe(404)
    expect(prismaMock.card.findMany).not.toHaveBeenCalled()
  })

  it('404s when the account vanishes between resolution and the owner read', async () => {
    mockAuth()
    // The account resolves (by User.pubkey), then the owner row is gone.
    vi.mocked(prismaMock.user.findUnique)
      .mockResolvedValueOnce({
        id: 'user-1',
        pubkey: mockPubkey,
        role: 'USER'
      } as any)
      .mockResolvedValueOnce(null)
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([] as any)

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)

    expect(res.status).toBe(404)
  })

  it('propagates an authentication failure', async () => {
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('no auth')
    )

    const req = createNextRequest('/api/wallet/cards')
    const res = await ListGet(req)

    expect(res.status).toBe(401)
  })
})

describe('PATCH /api/wallet/cards/[id]', () => {
  it('lets the caller disable their own card', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      blockedAt: null,
      disabledAt: null
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ disabledAt: new Date('2026-01-02T00:00:00Z') }) as any
    )

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { enabled: false }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))
    const body: any = await assertResponse(res, 200)

    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'card-1' },
        data: { disabledAt: expect.any(Date) }
      })
    )
    expect(body).toMatchObject({ id: 'card-1', disabled: true })
  })

  it('lets the caller re-enable their own disabled card', async () => {
    const disabledAt = new Date('2026-01-02T00:00:00Z')
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      blockedAt: null,
      disabledAt
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ disabledAt: null }) as any
    )

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { enabled: true }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))
    const body: any = await assertResponse(res, 200)

    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { disabledAt: null } })
    )
    expect(body).toMatchObject({ id: 'card-1', disabled: false })
  })

  it('lets the caller bind their own card to their primary wallet', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey,
      remoteWallets: [{ id: 'wallet-default' }]
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      remoteWalletId: null,
      blockedAt: null,
      disabledAt: null
    } as any)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      status: 'ACTIVE'
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ remoteWalletId: 'wallet-default' }) as any
    )

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { linkDefaultWallet: true }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))
    const body: any = await assertResponse(res, 200)

    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'card-1' },
        data: { remoteWalletId: 'wallet-default' }
      })
    )
    expect(body).toMatchObject({
      id: 'card-1',
      remoteWalletId: 'wallet-default',
      defaultRemoteWalletId: 'wallet-default'
    })
  })

  it('409s when binding without a primary wallet', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey,
      remoteWallets: []
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      remoteWalletId: null,
      blockedAt: null,
      disabledAt: null
    } as any)

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { linkDefaultWallet: true }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))

    expect(res.status).toBe(409)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it("404s instead of updating someone else's card", async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-2',
      blockedAt: null,
      disabledAt: null
    } as any)

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { enabled: false }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))

    expect(res.status).toBe(404)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects toggling a blocked card', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      blockedAt: new Date('2026-01-02T00:00:00Z'),
      disabledAt: null
    } as any)

    const req = createNextRequest('/api/wallet/cards/card-1', {
      method: 'PATCH',
      body: { enabled: false }
    })
    const res = await UpdateCard(req, createParamsPromise({ id: 'card-1' }))

    expect(res.status).toBe(409)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/wallet/cards/[id] — master card designation', () => {
  function mockOwner(cardOverrides: Partial<any> = {}) {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey,
      remoteWallets: []
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      remoteWalletId: null,
      kind: 'SIMPLE',
      blockedAt: null,
      disabledAt: null,
      ...cardOverrides
    } as any)
  }

  function patchKind(kind: 'SIMPLE' | 'MASTER') {
    return UpdateCard(
      createNextRequest('/api/wallet/cards/card-1', {
        method: 'PATCH',
        body: { kind }
      }),
      createParamsPromise({ id: 'card-1' })
    )
  }

  it('lets the owner promote their own card, demoting the previous one', async () => {
    mockOwner()
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-old'
    } as any)
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ kind: 'MASTER' }) as any
    )

    const body: any = await assertResponse(await patchKind('MASTER'), 200)

    expect(body.kind).toBe('MASTER')
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', kind: 'MASTER', id: { not: 'card-1' } },
      data: { kind: 'SIMPLE' }
    })
    // Kind-only PATCH must not disturb enabled/binding state.
    expect(prismaMock.card.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 'card-1' }, data: {} })
    )
  })

  it('demotes back to SIMPLE', async () => {
    mockOwner({ kind: 'MASTER' })
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null as any)
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ kind: 'SIMPLE' }) as any
    )

    const body: any = await assertResponse(await patchKind('SIMPLE'), 200)

    expect(body.kind).toBe('SIMPLE')
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: { id: 'card-1', kind: 'MASTER' },
      data: { kind: 'SIMPLE' }
    })
  })

  it("404s on another user's card rather than leaking its existence", async () => {
    mockOwner({ userId: 'someone-else' })

    expect((await patchKind('MASTER')).status).toBe(404)
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
  })

  it('rejects a blocked card with 409', async () => {
    mockOwner({ blockedAt: new Date('2026-01-02T00:00:00Z') })

    expect((await patchKind('MASTER')).status).toBe(409)
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
  })

  it('rejects combining kind with another action', async () => {
    mockOwner()

    const res = await UpdateCard(
      createNextRequest('/api/wallet/cards/card-1', {
        method: 'PATCH',
        body: { kind: 'MASTER', enabled: false }
      }),
      createParamsPromise({ id: 'card-1' })
    )

    expect(res.status).toBe(400)
  })
})

describe('PATCH /api/wallet/cards/[id] — bind a specific wallet', () => {
  function mockOwnerCard(cardOverrides: Partial<any> = {}) {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      pubkey: mockPubkey,
      remoteWallets: [{ id: 'wallet-default' }]
    } as any)
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      id: 'card-1',
      userId: 'user-1',
      remoteWalletId: null,
      kind: 'SIMPLE',
      blockedAt: null,
      disabledAt: null,
      ...cardOverrides
    } as any)
  }

  function patchWallet(body: Record<string, unknown>) {
    return UpdateCard(
      createNextRequest('/api/wallet/cards/card-1', {
        method: 'PATCH',
        body
      }),
      createParamsPromise({ id: 'card-1' })
    )
  }

  it('binds the caller’s card to a wallet they own', async () => {
    mockOwnerCard()
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-2',
      userId: 'user-1',
      status: 'ACTIVE'
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ remoteWalletId: 'wallet-2' }) as any
    )

    const body: any = await assertResponse(
      await patchWallet({ remoteWalletId: 'wallet-2' }),
      200
    )

    expect(body.remoteWalletId).toBe('wallet-2')
    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'card-1' },
        data: { remoteWalletId: 'wallet-2' }
      })
    )
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'card.wallet_bound',
        metadata: expect.objectContaining({
          cardId: 'card-1',
          remoteWalletId: 'wallet-2'
        })
      })
    )
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'nwc.assigned_to_card' })
    )
  })

  it('unbinds when remoteWalletId is null', async () => {
    mockOwnerCard({ remoteWalletId: 'wallet-old' })
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ remoteWalletId: null }) as any
    )

    const body: any = await assertResponse(
      await patchWallet({ remoteWalletId: null }),
      200
    )

    expect(body.remoteWalletId).toBeNull()
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { remoteWalletId: null } })
    )
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'card.wallet_unbound',
        metadata: expect.objectContaining({
          previousRemoteWalletId: 'wallet-old',
          remoteWalletId: null
        })
      })
    )
  })

  it('does not log when the card is already bound to that wallet', async () => {
    mockOwnerCard({ remoteWalletId: 'wallet-2' })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-2',
      userId: 'user-1',
      status: 'ACTIVE'
    } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue(
      makeCardRow({ remoteWalletId: 'wallet-2' }) as any
    )

    await assertResponse(await patchWallet({ remoteWalletId: 'wallet-2' }), 200)

    expect(logActivity.fireAndForget).not.toHaveBeenCalled()
  })

  it('404s on another user’s card', async () => {
    mockOwnerCard({ userId: 'user-2' })

    expect((await patchWallet({ remoteWalletId: 'wallet-2' })).status).toBe(404)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
  })

  it('rejects a missing wallet', async () => {
    mockOwnerCard()
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)

    const res = await patchWallet({ remoteWalletId: 'wallet-missing' })

    expect(res.status).toBe(400)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it.each(['REVOKED', 'DEAD'] as const)('rejects a %s wallet', async status => {
    mockOwnerCard()
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-2',
      userId: 'user-1',
      status
    } as any)

    const res = await patchWallet({ remoteWalletId: 'wallet-2' })

    expect(res.status).toBe(400)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects a wallet owned by someone else', async () => {
    mockOwnerCard()
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'wallet-2',
      userId: 'user-2',
      status: 'ACTIVE'
    } as any)

    const res = await patchWallet({ remoteWalletId: 'wallet-2' })
    const body: any = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.message).toBe('Wallet does not belong to the card owner')
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects rebinding a blocked card', async () => {
    mockOwnerCard({ blockedAt: new Date('2026-01-02T00:00:00Z') })

    const res = await patchWallet({ remoteWalletId: null })

    expect(res.status).toBe(409)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
  })

  it('rejects combining a wallet bind with another action', async () => {
    mockOwnerCard()

    const res = await patchWallet({
      remoteWalletId: 'wallet-2',
      enabled: false
    })

    expect(res.status).toBe(400)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects an empty wallet id', async () => {
    mockOwnerCard()

    const res = await patchWallet({ remoteWalletId: '' })

    expect(res.status).toBe(400)
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
  })
})
