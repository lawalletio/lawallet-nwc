import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createCardFixture,
  createCardDesignFixture,
  createNtag424Fixture,
  createRemoteWalletFixture
} from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 }
  }))
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

// The role and scope rules stay real; only who is calling is stubbed.
vi.mock('@/lib/auth/unified-auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth/unified-auth')>()),
  authenticateWithPermission: vi.fn()
}))

import { GET, PATCH, DELETE } from '@/app/api/cards/[id]/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission, Role } from '@/lib/auth/permissions'

const mockAdmin = () =>
  vi.mocked(authenticateWithPermission).mockResolvedValue({
    pubkey: 'admin',
    role: Role.ADMIN,
    method: 'jwt'
  })

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/cards/[id]', () => {
  it('returns card details for admin', async () => {
    mockAdmin()
    const design = createCardDesignFixture()
    const ntag424 = createNtag424Fixture()
    const card = {
      ...createCardFixture(),
      design,
      ntag424,
      user: { pubkey: 'a'.repeat(64) }
    }
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)

    const req = createNextRequest(`/api/cards/${card.id}`)
    const res = await GET(req, createParamsPromise({ id: card.id }))
    const body: any = await assertResponse(res, 200)

    expect(body.id).toBe(card.id)
    expect(body.design).toBeDefined()

    // The detail view must never select the NTAG424 keys.
    const arg: any = vi.mocked(prismaMock.card.findUnique).mock.calls[0][0]
    expect(arg.select.ntag424.select.cid).toBe(true)
    expect(arg.select.ntag424.select.k0).toBeUndefined()
  })

  it('returns 404 for nonexistent card', async () => {
    mockAdmin()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/cards/nonexistent')
    const res = await GET(req, createParamsPromise({ id: 'nonexistent' }))

    expect(res.status).toBe(404)
  })

  it('rejects non-admin', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/cards/some-id')
    const res = await GET(req, createParamsPromise({ id: 'some-id' }))

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/cards/[id] pairing code', () => {
  it.each([
    ['ADMIN', { role: Role.ADMIN }, true],
    ['OPERATOR', { role: Role.OPERATOR }, true],
    ['VIEWER', { role: Role.VIEWER }, false],
    [
      'a device token that only reads cards',
      { role: Role.ADMIN, scopes: [Permission.CARDS_READ], deviceToken: true },
      false
    ],
    [
      'a device token that writes cards',
      {
        role: Role.USER,
        scopes: [Permission.CARDS_READ, Permission.CARDS_WRITE],
        deviceToken: true
      },
      true
    ]
  ])('%s sees the pairing code: %s', async (_, caller, sees) => {
    vi.mocked(authenticateWithPermission).mockResolvedValue({
      pubkey: 'caller',
      method: 'jwt',
      ...caller
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue({
      ...createCardFixture(),
      otc: 'otc-1',
      design: createCardDesignFixture(),
      ntag424: null,
      user: null
    } as any)

    const body: any = await assertResponse(
      await GET(
        createNextRequest('/api/cards/c1'),
        createParamsPromise({ id: 'c1' })
      ),
      200
    )
    expect(body.otc).toBe(sees ? 'otc-1' : undefined)
  })
})

describe('DELETE /api/cards/[id]', () => {
  it('deletes card and NTAG424 in transaction', async () => {
    mockAdmin()
    const card = createCardFixture({ ntag424Cid: 'ntag-cid-123' })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: card.id }])

    const req = createNextRequest(`/api/cards/${card.id}`, { method: 'DELETE' })
    const res = await DELETE(req, createParamsPromise({ id: card.id }))
    const body: any = await assertResponse(res, 200)

    expect(body).toMatchObject({
      message: 'Card and associated NTAG424 deleted successfully',
      cardId: card.id,
      ntag424Cid: 'ntag-cid-123'
    })
  })

  it('returns 404 for nonexistent card', async () => {
    mockAdmin()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/cards/nonexistent', {
      method: 'DELETE'
    })
    const res = await DELETE(req, createParamsPromise({ id: 'nonexistent' }))

    expect(res.status).toBe(404)
  })

  it('handles card without NTAG424', async () => {
    mockAdmin()
    const card = createCardFixture({ ntag424Cid: null })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: card.id }])

    const req = createNextRequest(`/api/cards/${card.id}`, { method: 'DELETE' })
    const res = await DELETE(req, createParamsPromise({ id: card.id }))
    const body: any = await assertResponse(res, 200)

    expect(body.ntag424Cid).toBeNull()
  })

  it('refuses deletion while a card payment is unresolved', async () => {
    mockAdmin()
    const card = createCardFixture({ ntag424Cid: 'ntag-cid-123' })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ id: card.id }])
    vi.mocked(prismaMock.cardPaymentAttempt.findFirst).mockResolvedValue({
      id: 'attempt-pending'
    } as any)

    const req = createNextRequest(`/api/cards/${card.id}`, { method: 'DELETE' })
    const res = await DELETE(req, createParamsPromise({ id: card.id }))
    const body: any = await assertResponse(res, 409)

    expect(body.error.message).toContain('unresolved payment')
    expect(prismaMock.card.delete).not.toHaveBeenCalled()
    expect(prismaMock.ntag424.delete).not.toHaveBeenCalled()
  })

  it('rejects non-admin', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/cards/some-id', { method: 'DELETE' })
    const res = await DELETE(req, createParamsPromise({ id: 'some-id' }))

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

// Helper for PATCH requests with a JSON body — keeps the call site terse so
// the test body is the payload + the URL. `createNextRequest` JSON-encodes
// the body object on its own; we pass the plain shape.
function patchReq(id: string, body: unknown) {
  return createNextRequest(`/api/cards/${id}`, {
    method: 'PATCH',
    body: body as Record<string, unknown>
  })
}

describe('PATCH /api/cards/[id]', () => {
  it('binds the card to a wallet owned by the same user', async () => {
    mockAdmin()
    const card = createCardFixture({
      userId: 'user-1',
      remoteWalletId: null
    })
    const wallet = createRemoteWalletFixture({
      userId: 'user-1',
      status: 'ACTIVE'
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as any
    )
    vi.mocked(prismaMock.card.update).mockResolvedValue({
      ...card,
      remoteWalletId: wallet.id,
      design: createCardDesignFixture(),
      ntag424: createNtag424Fixture(),
      user: { pubkey: 'a'.repeat(64) }
    } as any)

    const res = await PATCH(
      patchReq(card.id, { remoteWalletId: wallet.id }),
      createParamsPromise({ id: card.id })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.id).toBe(card.id)
    expect(body.remoteWalletId).toBe(wallet.id)
    // The update call should set the binding to the new wallet id.
    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: card.id },
        data: { remoteWalletId: wallet.id }
      })
    )
  })

  it('unbinds when remoteWalletId is null', async () => {
    mockAdmin()
    const card = createCardFixture({
      userId: 'user-1',
      remoteWalletId: 'wallet-old'
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue({
      ...card,
      remoteWalletId: null,
      design: createCardDesignFixture(),
      ntag424: createNtag424Fixture(),
      user: { pubkey: 'a'.repeat(64) }
    } as any)

    const res = await PATCH(
      patchReq(card.id, { remoteWalletId: null }),
      createParamsPromise({ id: card.id })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.remoteWalletId).toBeNull()
    expect(prismaMock.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { remoteWalletId: null }
      })
    )
    // No wallet lookup when unbinding — saves a round-trip.
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
  })

  it('returns 404 for nonexistent card', async () => {
    mockAdmin()
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(null)

    const res = await PATCH(
      patchReq('nope', { remoteWalletId: 'whatever' }),
      createParamsPromise({ id: 'nope' })
    )

    expect(res.status).toBe(404)
  })

  it('rejects a wallet whose status is REVOKED', async () => {
    mockAdmin()
    const card = createCardFixture({ userId: 'user-1', remoteWalletId: null })
    const wallet = createRemoteWalletFixture({
      userId: 'user-1',
      status: 'REVOKED'
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as any
    )

    const res = await PATCH(
      patchReq(card.id, { remoteWalletId: wallet.id }),
      createParamsPromise({ id: card.id })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects a wallet that does not belong to the card owner', async () => {
    mockAdmin()
    const card = createCardFixture({ userId: 'user-1', remoteWalletId: null })
    const wallet = createRemoteWalletFixture({
      userId: 'user-2', // different owner
      status: 'ACTIVE'
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as any
    )

    const res = await PATCH(
      patchReq(card.id, { remoteWalletId: wallet.id }),
      createParamsPromise({ id: card.id })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  describe('unowned card', () => {
    // A tap on an unowned card spends from whatever wallet it is bound to, so
    // CARDS_WRITE alone must not point one at somebody else's wallet.
    function seed(walletOwner: string) {
      const card = createCardFixture({ userId: null, remoteWalletId: null })
      const wallet = createRemoteWalletFixture({
        userId: walletOwner,
        status: 'ACTIVE'
      })
      vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
      vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
        wallet as any
      )
      vi.mocked(prismaMock.card.update).mockResolvedValue({
        ...card,
        remoteWalletId: wallet.id,
        design: createCardDesignFixture(),
        ntag424: createNtag424Fixture(),
        user: null
      } as any)
      return PATCH(
        patchReq(card.id, { remoteWalletId: wallet.id }),
        createParamsPromise({ id: card.id })
      )
    }

    function mockOperator(deviceToken = false) {
      vi.mocked(authenticateWithPermission).mockResolvedValue({
        pubkey: 'operator',
        role: Role.OPERATOR,
        method: 'jwt',
        ...(deviceToken && { deviceToken: true, scopes: ['cards:write'] })
      } as any)
      vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
        user: { id: 'operator-1', pubkey: 'operator', role: 'OPERATOR' }
      } as any)
    }

    it('403s an OPERATOR binding it to another user’s wallet', async () => {
      mockOperator()

      const res = await seed('victim-1')

      expect(res.status).toBe(403)
      expect(prismaMock.card.update).not.toHaveBeenCalled()
    })

    it('403s a device token, even for its owner’s wallet', async () => {
      mockOperator(true)

      const res = await seed('operator-1')

      expect(res.status).toBe(403)
      expect(prismaMock.card.update).not.toHaveBeenCalled()
    })

    it('lets an OPERATOR bind it to their own wallet', async () => {
      mockOperator()

      await assertResponse(await seed('operator-1'), 200)
    })

    it('lets an ADMIN session bind it to any wallet', async () => {
      mockAdmin()

      await assertResponse(await seed('victim-1'), 200)
    })
  })

  it('rejects unauthenticated callers', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new Error('unauthorized')
    )

    const res = await PATCH(
      patchReq('any-id', { remoteWalletId: null }),
      createParamsPromise({ id: 'any-id' })
    )

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('PATCH /api/cards/[id] — master card designation', () => {
  /** Wire up the reads the kind branch performs, plus the response re-read. */
  function mockMasterLookup(cardId: string, currentMasterId: string | null) {
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(
      currentMasterId ? ({ id: currentMasterId } as any) : (null as any)
    )
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue({
      ...createCardFixture({ id: cardId, userId: 'user-1' }),
      kind: 'MASTER',
      design: createCardDesignFixture(),
      ntag424: createNtag424Fixture(),
      user: { pubkey: 'a'.repeat(64) }
    } as any)
  }

  it('promotes the card and demotes the holder’s previous master', async () => {
    mockAdmin()
    const card = createCardFixture({ userId: 'user-1', kind: 'SIMPLE' })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    mockMasterLookup(card.id, 'card-old')

    const res = await PATCH(
      patchReq(card.id, { kind: 'MASTER' }),
      createParamsPromise({ id: card.id })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.kind).toBe('MASTER')
    // Demote-first — the partial unique index is checked mid-transaction.
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', kind: 'MASTER', id: { not: card.id } },
      data: { kind: 'SIMPLE' }
    })
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: { id: card.id, userId: 'user-1' },
      data: { kind: 'MASTER' }
    })
  })

  it('leaves the wallet binding untouched on a kind-only PATCH', async () => {
    mockAdmin()
    const card = createCardFixture({
      userId: 'user-1',
      remoteWalletId: 'wallet-keep'
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    mockMasterLookup(card.id, null)

    await PATCH(
      patchReq(card.id, { kind: 'MASTER' }),
      createParamsPromise({ id: card.id })
    )

    // `remoteWalletId` is absent, not null — the binding must survive.
    expect(prismaMock.card.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: card.id }, data: {} })
    )
    expect(prismaMock.remoteWallet.findUnique).not.toHaveBeenCalled()
  })

  it('demotes back to SIMPLE without touching siblings', async () => {
    mockAdmin()
    const card = createCardFixture({ userId: 'user-1', kind: 'MASTER' })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null as any)
    vi.mocked(prismaMock.card.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(prismaMock.card.update).mockResolvedValue({
      ...card,
      kind: 'SIMPLE',
      design: createCardDesignFixture(),
      ntag424: createNtag424Fixture(),
      user: { pubkey: 'a'.repeat(64) }
    } as any)

    const res = await PATCH(
      patchReq(card.id, { kind: 'SIMPLE' }),
      createParamsPromise({ id: card.id })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.kind).toBe('SIMPLE')
    expect(prismaMock.card.updateMany).toHaveBeenCalledWith({
      where: { id: card.id, kind: 'MASTER' },
      data: { kind: 'SIMPLE' }
    })
  })

  it('rejects an unpaired card with 400', async () => {
    mockAdmin()
    const card = createCardFixture({ userId: null })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)

    const res = await PATCH(
      patchReq(card.id, { kind: 'MASTER' }),
      createParamsPromise({ id: card.id })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.card.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects a blocked card with 409', async () => {
    mockAdmin()
    const card = createCardFixture({
      userId: 'user-1',
      blockedAt: new Date()
    })
    vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as any)

    const res = await PATCH(
      patchReq(card.id, { kind: 'MASTER' }),
      createParamsPromise({ id: card.id })
    )

    expect(res.status).toBe(409)
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('rejects an empty payload with 400', async () => {
    mockAdmin()

    const res = await PATCH(
      patchReq('any-id', {}),
      createParamsPromise({ id: 'any-id' })
    )

    expect(res.status).toBe(400)
  })
})
