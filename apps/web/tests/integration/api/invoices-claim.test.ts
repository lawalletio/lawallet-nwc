import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'crypto'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxJsonBodySize: 102400 }
  }))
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
  authenticate: vi
    .fn()
    .mockResolvedValue({ pubkey: 'a'.repeat(64), role: 'USER', method: 'jwt' })
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn().mockResolvedValue({ domain: 'test.com' })
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

vi.mock('@/lib/wallet/lncurl-wallet', () => ({
  mintCourtesyLncurlWallet: vi.fn(async () => null)
}))

vi.mock('@/lib/silent-payments', () => ({
  unpublishBip353: vi.fn(async () => {})
}))

import { POST } from '@/app/api/invoices/[id]/claim/route'
import { eventBus } from '@/lib/events/event-bus'
import { unpublishBip353 } from '@/lib/silent-payments'
import { logger } from '@/lib/logger'
import { getSettings } from '@/lib/settings'
import { mintCourtesyLncurlWallet } from '@/lib/wallet/lncurl-wallet'

// Deterministic preimage + matching payment hash
const PREIMAGE = 'a'.repeat(64)
const PAYMENT_HASH = createHash('sha256')
  .update(Buffer.from(PREIMAGE, 'hex'))
  .digest('hex')

const baseInvoice = {
  id: 'inv-1',
  paymentHash: PAYMENT_HASH,
  bolt11: 'lnbc...',
  amountSats: 21,
  description: 'Registration',
  purpose: 'REGISTRATION' as const,
  metadata: { username: 'alice' },
  status: 'PENDING' as const,
  preimage: null as string | null,
  userId: 'user-1',
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  createdAt: new Date(),
  paidAt: null
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(getSettings).mockResolvedValue({ domain: 'test.com' })
  vi.mocked(mintCourtesyLncurlWallet).mockResolvedValue(null)
  vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
    id: 'user-1',
    pubkey: 'a'.repeat(64)
  } as any)
  // The claim flips PENDING → PAID with a conditional updateMany; default to
  // "this request won the race". Tests for the race override with count: 0.
  vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({
    count: 1
  } as any)
})

describe('POST /api/invoices/[id]/claim', () => {
  it('rejects invalid preimage format', async () => {
    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: 'not-hex' }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(400)
  })

  it('returns 404 when invoice not found', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(404)
  })

  it('rejects claim when invoice belongs to another user', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      userId: 'other-user'
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(403)
  })

  it('rejects already claimed invoice with 409', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      status: 'PAID',
      preimage: PREIMAGE
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(409)
  })

  it('rejects an expired invoice without proof of payment', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      expiresAt: new Date(Date.now() - 60_000)
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: 'b'.repeat(64) }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(400)
  })

  it('sweeps an expired invoice conditionally so a concurrent claim survives', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      expiresAt: new Date(Date.now() - 60_000)
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: 'b'.repeat(64) }
    })
    await POST(req, createParamsPromise({ id: 'inv-1' }))

    // `invoice` is a stale read: a concurrent claim may have committed PAID
    // and created the address between it and this write. An unconditional
    // `update` would clobber that to EXPIRED, leaving a paid invoice the user
    // can't see. The guard must be part of the where clause.
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'inv-1', status: 'PENDING' }),
        data: { status: 'EXPIRED' }
      })
    )
  })

  it.each(['PENDING', 'EXPIRED'])(
    'accepts a valid preimage after the invoice expired (%s)',
    async status => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...baseInvoice,
        status,
        expiresAt: new Date(Date.now() - 60_000)
      } as any)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
      vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 1 })

      const req = createNextRequest('/api/invoices/inv-1/claim', {
        method: 'POST',
        body: { preimage: PREIMAGE }
      })
      const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

      expect(res.status).toBe(200)
      expect(prismaMock.lightningAddress.create).toHaveBeenCalledTimes(1)
    }
  )

  it('keeps the expiry of an invoice that does not buy an address', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      purpose: 'LUD16_PAYMENT',
      expiresAt: new Date(Date.now() - 60_000)
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(400)
  })

  it('marks an invoice that buys no address as paid, once', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      purpose: 'LUD16_PAYMENT'
    } as any)
    const claim = () =>
      POST(
        createNextRequest('/api/invoices/inv-1/claim', {
          method: 'POST',
          body: { preimage: PREIMAGE }
        }),
        createParamsPromise({ id: 'inv-1' })
      )

    expect((await claim()).status).toBe(200)
    expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith({
      where: { id: 'inv-1', status: 'PENDING' },
      data: { status: 'PAID', preimage: PREIMAGE, paidAt: expect.any(Date) }
    })
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
    expect(
      vi.mocked(eventBus.emit).mock.calls.map(([event]) => event.type)
    ).toEqual(['invoices:updated'])

    // A second request finds the row no longer pending.
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({
      count: 0
    } as any)
    expect((await claim()).status).toBe(409)
  })

  it('answers 409 when the username is taken while the address is being created', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.create).mockRejectedValue(
      Object.assign(new Error('Unique constraint'), { code: 'P2002' })
    )

    const res = await POST(
      createNextRequest('/api/invoices/inv-1/claim', {
        method: 'POST',
        body: { preimage: PREIMAGE }
      }),
      createParamsPromise({ id: 'inv-1' })
    )

    expect(res.status).toBe(409)
    expect(JSON.stringify(await res.json())).toMatch(/Username was taken/)
  })

  it('rejects preimage that does not hash to paymentHash', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )

    const wrongPreimage = 'b'.repeat(64)
    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: wrongPreimage }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(400)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('marks invoice PAID and creates lightning address on REGISTRATION', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))
    const body: any = await assertResponse(res, 200)

    expect(body.success).toBe(true)
    expect(body.username).toBe('alice')
    expect(body.lightningAddress).toBe('alice@test.com')

    // Invoice flipped PAID with preimage via the conditional (race-safe)
    // updateMany — only a still-PENDING row may transition.
    expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'inv-1', status: { in: ['PENDING', 'EXPIRED'] } },
        data: expect.objectContaining({
          status: 'PAID',
          preimage: PREIMAGE
        })
      })
    )
    // Lightning address created as the user's primary
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          username: 'alice',
          userId: 'user-1',
          isPrimary: true,
          mode: 'IDLE'
        })
      })
    )
  })

  it('rejects address-creating claims when user address registration is disabled', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      registration_user_enabled: 'false'
    })
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(403)
    expect(prismaMock.invoice.update).not.toHaveBeenCalled()
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('returns 409 when a concurrent claim wins the PENDING → PAID race', async () => {
    vi.mocked(prismaMock.invoice.findUnique)
      .mockResolvedValueOnce(baseInvoice as any)
      .mockResolvedValue({ metadata: { username: 'winner' } } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    // The row was still PENDING when read, but a parallel request flipped it
    // first — the conditional update matches zero rows.
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({
      count: 0
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(409)
    // It names the address the payment did buy.
    expect(await res.json()).toMatchObject({
      error: { details: { username: 'winner' } }
    })
    // The losing claim must not create the address either (same transaction).
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('returns 409 when username was taken between invoice + claim', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      userId: 'someone-else'
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(409)
    // Invoice still marked paid (preimage valid), but address not created
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('creates the address with another username when the owner sends one', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue({ count: 1 })

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE, username: 'hal' }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(200)
    expect(prismaMock.lightningAddress.findUnique).toHaveBeenCalledWith({
      where: { username: 'hal' }
    })
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ username: 'hal' })
    })
    // The invoice says what it paid for.
    expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith({
      where: { id: 'inv-1', status: { in: ['PENDING', 'EXPIRED'] } },
      data: expect.objectContaining({ metadata: { username: 'hal' } })
    })
  })

  it.each([
    ['a username that is not valid', { username: 'No Way' }, {}, 400],
    ['a wrong preimage', { username: 'hal', preimage: 'bb' }, {}, 400],
    ['an invoice of someone else', { username: 'hal' }, { userId: 'x' }, 403],
    ['a claimed invoice', { username: 'hal' }, { status: 'PAID' }, 409]
  ])('refuses another username with %s', async (_, body, over, status) => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      ...over
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE, ...body }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(status)
    if (status === 409) {
      expect((await res.json()).error.details).toEqual({ username: 'alice' })
    }
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('deletes the old lightning address before creating the new one', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue(
      baseInvoice as any
    )
    // Username free globally but user already has a primary address.
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      username: 'old-name',
      userId: 'user-1',
      isPrimary: true,
      silentPaymentAddress: null,
      bolt12Offer: 'lno1xyz'
    } as any)
    // Best effort: a DNS provider that is down must not fail the claim.
    vi.mocked(unpublishBip353).mockRejectedValueOnce(new Error('dns down'))

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))
    await assertResponse(res, 200)

    // Delete the existing primary address by its `username` (its real PK),
    // then recreate the new one as primary.
    expect(prismaMock.lightningAddress.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'old-name' } })
    )
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          username: 'alice',
          userId: 'user-1',
          isPrimary: true,
          mode: 'IDLE'
        })
      })
    )
    // The replaced primary's BIP-353 record goes with it.
    expect(unpublishBip353).toHaveBeenCalledWith('old-name')
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'old-name' }),
        'BIP-353 record cleanup failed'
      )
    )
  })

  it('rejects REGISTRATION invoice missing username metadata', async () => {
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      ...baseInvoice,
      metadata: {}
    } as any)

    const req = createNextRequest('/api/invoices/inv-1/claim', {
      method: 'POST',
      body: { preimage: PREIMAGE }
    })
    const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

    expect(res.status).toBe(400)
  })

  describe('WALLET_ADDRESS purpose', () => {
    it('creates the primary and mints nothing when this is the only address and LNCurl is off', async () => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...baseInvoice,
        purpose: 'WALLET_ADDRESS',
        metadata: { username: 'alice' }
      } as any)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
      vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
      vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue({} as any)

      const req = createNextRequest('/api/invoices/inv-1/claim', {
        method: 'POST',
        body: { preimage: PREIMAGE }
      })
      const res = await POST(req, createParamsPromise({ id: 'inv-1' }))
      await assertResponse(res, 200)

      expect(prismaMock.lightningAddress.delete).not.toHaveBeenCalled()
      expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            username: 'alice',
            userId: 'user-1',
            isPrimary: true,
            mode: 'IDLE'
          })
        })
      )
    })

    function firstWalletAddressClaim() {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...baseInvoice,
        purpose: 'WALLET_ADDRESS',
        metadata: { username: 'alice' }
      } as any)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
      vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
      vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue({} as any)
      return POST(
        createNextRequest('/api/invoices/inv-1/claim', {
          method: 'POST',
          body: { preimage: PREIMAGE }
        }),
        createParamsPromise({ id: 'inv-1' })
      )
    }

    it('binds an ACTIVE wallet the account already has to its first address', async () => {
      vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue({
        id: 'own-wallet'
      } as any)

      await assertResponse(await firstWalletAddressClaim(), 200)

      expect(mintCourtesyLncurlWallet).not.toHaveBeenCalled()
      expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isPrimary: true,
            mode: 'CUSTOM_NWC',
            remoteWalletId: 'own-wallet'
          })
        })
      )
    })

    it('binds a minted courtesy wallet to the first address', async () => {
      vi.mocked(mintCourtesyLncurlWallet).mockResolvedValue({
        id: 'curl-1'
      } as any)

      await assertResponse(await firstWalletAddressClaim(), 200)

      expect(mintCourtesyLncurlWallet).toHaveBeenCalledWith('user-1')
      expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            isPrimary: true,
            mode: 'CUSTOM_NWC',
            remoteWalletId: 'curl-1'
          })
        })
      )
    })

    it('returns 503 and leaves the invoice PENDING when the courtesy mint fails', async () => {
      vi.mocked(mintCourtesyLncurlWallet).mockRejectedValue(
        new Error('LNCurl server unreachable')
      )

      await assertResponse(await firstWalletAddressClaim(), 503)

      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
    })

    it('creates a non-primary address and does not touch the existing primary', async () => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...baseInvoice,
        purpose: 'WALLET_ADDRESS',
        metadata: { username: 'secondary1' }
      } as any)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
      vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue({} as any)

      const req = createNextRequest('/api/invoices/inv-1/claim', {
        method: 'POST',
        body: { preimage: PREIMAGE }
      })
      const res = await POST(req, createParamsPromise({ id: 'inv-1' }))
      await assertResponse(res, 200)

      // Must NOT delete the existing primary — this is an "add secondary"
      // operation, not a swap.
      expect(prismaMock.lightningAddress.delete).not.toHaveBeenCalled()
      expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            username: 'secondary1',
            userId: 'user-1',
            isPrimary: false,
            mode: 'IDLE'
          })
        })
      )
    })

    it('returns 409 when the username was taken between invoice + claim', async () => {
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
        ...baseInvoice,
        purpose: 'WALLET_ADDRESS',
        metadata: { username: 'secondary1' }
      } as any)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'secondary1',
        userId: 'someone-else'
      } as any)

      const req = createNextRequest('/api/invoices/inv-1/claim', {
        method: 'POST',
        body: { preimage: PREIMAGE }
      })
      const res = await POST(req, createParamsPromise({ id: 'inv-1' }))

      expect(res.status).toBe(409)
      expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
    })
  })
})
