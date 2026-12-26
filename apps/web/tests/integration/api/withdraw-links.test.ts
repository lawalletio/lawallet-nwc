import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import {
  mockRawQueryRows,
  prismaMock,
  resetPrismaMock
} from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { createRemoteWalletFixture } from '@/tests/helpers/fixtures'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { withdrawLinkStore } from '@/tests/helpers/withdraw-link-store'
import { AuthenticationError, NotFoundError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 },
    nwcVault: { secret: 'test-vault-secret-minimum-32-characters!!' }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn,
  getCurrentReqId: () => undefined
}))
vi.mock('@/lib/activity-log', () => ({
  logActivity: { fireAndForget: vi.fn() },
  ActivityEvent: new Proxy({}, { get: (_, key) => key })
}))
vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  getClientIp: () => '203.0.113.1',
  RateLimitPresets: { withdrawLink: {}, withdrawLinkClaim: {}, default: {} }
}))
vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'https://w.example')
}))
vi.mock('@/lib/auth/account', () => ({ requireUserId: vi.fn() }))
vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  nwcWalletCanSend: vi.fn(async () => true)
}))
vi.mock('@/lib/wallet/drivers', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/wallet/drivers')>()),
  driverForWallet: vi.fn()
}))
vi.mock('@/lib/wallet/card-activation-onboarding', () => ({
  resolveClaimWallet: vi.fn()
}))
vi.mock('@/lib/proxy/lnurl', () => ({
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn()
}))

import { GET as List, POST as Create } from '@/app/api/withdraw-links/route'
import { GET as Detail } from '@/app/api/withdraw-links/[id]/route'
import { POST as Reclaim } from '@/app/api/withdraw-links/[id]/reclaim/route'
import {
  GET as Preview,
  POST as Claim
} from '@/app/api/withdraw-links/claim/[token]/route'
import { GET as Lnurl } from '@/app/api/withdraw-links/lnurl/[token]/route'
import { GET as Callback } from '@/app/api/withdraw-links/lnurl/cb/route'
import { logActivity } from '@/lib/activity-log'
import { requireUserId } from '@/lib/auth/account'
import { logger } from '@/lib/logger'
import {
  fetchDestinationMetadata,
  requestDestinationInvoice
} from '@/lib/proxy/lnurl'
import { resolveClaimWallet } from '@/lib/wallet/card-activation-onboarding'
import { driverForWallet } from '@/lib/wallet/drivers'
import { nwcWalletCanSend } from '@/lib/wallet/nwc-send-capability'
import { generateToken, hashToken, sealToken } from '@/lib/withdraw-links/token'

const OWNER = 'owner-user'
const SOURCE = createRemoteWalletFixture({ id: 'source-wallet', userId: OWNER })
const driver = {
  payInvoice: vi.fn(),
  lookupPayment: vi.fn(),
  makeInvoice: vi.fn()
}

function signIn(userId: string | null) {
  if (userId === null) {
    vi.mocked(requireUserId).mockRejectedValue(
      new AuthenticationError('No auth')
    )
    return
  }
  vi.mocked(requireUserId).mockResolvedValue(userId)
}

/** A link row behind the stateful store, reachable by its real token. */
function linkWithToken(overrides: Record<string, unknown> = {}) {
  const token = generateToken()
  const id = crypto.randomUUID()
  const store = withdrawLinkStore({
    id,
    userId: OWNER,
    walletId: SOURCE.id,
    tokenHash: hashToken(token),
    tokenEnc: sealToken(id, token),
    ...overrides
  })
  return { token, store }
}

async function json(res: Response) {
  return { status: res.status, body: (await res.json()) as any }
}

function deepKeys(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([k, v]) => [k, ...deepKeys(v)])
}

const SECRET_KEYS = [
  'token',
  'tokenHash',
  'tokenEnc',
  'walletId',
  'userId',
  'paymentHash',
  'bolt11',
  'preimage',
  'lastError',
  'config',
  'connectionString'
]

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(driverForWallet).mockReturnValue({ driver, config: {} } as never)
  vi.mocked(prismaMock.remoteWallet.findUnique).mockImplementation((async ({
    where
  }: {
    where: { id: string }
  }) => (where.id === SOURCE.id ? SOURCE : null)) as never)
})

describe('owner routes', () => {
  const createBody = (overrides: Record<string, unknown> = {}) => ({
    remoteWalletId: SOURCE.id,
    amountSats: 1000,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides
  })
  const post = (body: unknown) =>
    Create(createNextRequest('/api/withdraw-links', { method: 'POST', body }))

  it('creates a link with share URLs and moves no funds', async () => {
    signIn(OWNER)
    mockRawQueryRows([{ id: 'wallet-row' }])
    vi.mocked(prismaMock.withdrawLink.create).mockImplementation((async ({
      data
    }: {
      data: Record<string, unknown>
    }) => ({
      ...data,
      status: 'ACTIVE',
      createdAt: new Date(),
      claimedAt: null,
      paidAt: null,
      revokedAt: null,
      paymentHash: null,
      feesPaidSats: null,
      lastError: null
    })) as never)

    const { status, body } = await json(
      await post(createBody({ description: 'gift' }))
    )

    expect(status).toBe(201)
    expect(body).toMatchObject({
      amountSats: 1000,
      status: 'ACTIVE',
      description: 'gift'
    })
    expect(body.landingUrl).toMatch(
      /^https:\/\/w\.example\/w\/[A-Za-z0-9_-]{43}$/
    )
    const data = vi.mocked(prismaMock.withdrawLink.create).mock.calls[0][0]
      .data as any
    // Stored as a hash plus a sealed copy, never in the clear.
    const token = body.landingUrl.split('/w/')[1]
    expect(data.tokenHash).toBe(hashToken(token))
    expect(JSON.stringify(data)).not.toContain(token)
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('creates nothing when the wallet changed owner meanwhile', async () => {
    signIn(OWNER)
    mockRawQueryRows([])

    expect((await post(createBody())).status).toBe(404)
    expect(prismaMock.withdrawLink.create).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated callers, foreign wallets and out-of-range input', async () => {
    signIn(null)
    expect((await post(createBody())).status).toBe(401)

    signIn('someone-else')
    expect((await post(createBody())).status).toBe(404)

    signIn(OWNER)
    expect((await post(createBody({ amountSats: 0 }))).status).toBe(400)
    expect(
      (
        await post(
          createBody({ expiresAt: new Date(Date.now() + 60_000).toISOString() })
        )
      ).status
    ).toBe(400)
    expect(prismaMock.withdrawLink.create).not.toHaveBeenCalled()
  })

  it('lists and shows only the caller’s own links', async () => {
    const { token, store } = linkWithToken()
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([store.row])
    signIn(OWNER)

    const list = await json(
      await List(createNextRequest('/api/withdraw-links'))
    )
    expect(list.status).toBe(200)
    expect(prismaMock.withdrawLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: OWNER } })
    )
    expect(list.body[0]).not.toHaveProperty('landingUrl')

    const detail = await json(
      await Detail(
        createNextRequest(`/api/withdraw-links/${store.row.id}`),
        createParamsPromise({ id: store.row.id })
      )
    )
    expect(detail.body.landingUrl).toBe(`https://w.example/w/${token}`)

    signIn('someone-else')
    const foreign = await Detail(
      createNextRequest(`/api/withdraw-links/${store.row.id}`),
      createParamsPromise({ id: store.row.id })
    )
    expect(foreign.status).toBe(404)
  })

  it('reclaims only an idle link', async () => {
    signIn(OWNER)
    const reclaim = (id: string) =>
      Reclaim(
        createNextRequest(`/api/withdraw-links/${id}/reclaim`, {
          method: 'POST'
        }),
        createParamsPromise({ id })
      )

    const { store } = linkWithToken()
    const ok = await json(await reclaim(store.row.id))
    expect(ok).toMatchObject({ status: 200, body: { status: 'REVOKED' } })
    // Idempotent once revoked.
    expect((await reclaim(store.row.id)).status).toBe(200)

    for (const status of ['PENDING', 'PAID'] as const) {
      const other = linkWithToken({ status, paymentHash: 'a'.repeat(64) })
      expect((await reclaim(other.store.row.id)).status).toBe(409)
      expect(other.store.row.status).toBe(status)
    }
  })
})

describe('public routes', () => {
  it('previews a link with allowlisted fields only', async () => {
    const { token } = linkWithToken({
      description: 'gift',
      status: 'PENDING',
      paymentHash: 'a'.repeat(64),
      bolt11: 'lnbc1secret',
      lastError: 'OUTCOME_UNKNOWN',
      nextReconcileAt: new Date(Date.now() + 60_000)
    })
    const { status, body } = await json(
      await Preview(
        createNextRequest(`/api/withdraw-links/claim/${token}`),
        createParamsPromise({ token })
      )
    )
    expect(status).toBe(200)
    expect(body).toMatchObject({ amountSats: 1000, status: 'PENDING' })
    expect(deepKeys(body).filter(k => SECRET_KEYS.includes(k))).toEqual([])
    expect(JSON.stringify(body)).not.toContain(token)

    const missing = await Preview(
      createNextRequest('/api/withdraw-links/claim/nope'),
      createParamsPromise({ token: 'nope' })
    )
    expect(missing.status).toBe(404)
  })

  it('serves a fixed-amount LUD-03 withdrawRequest', async () => {
    const { token } = linkWithToken({ amountSats: 2100 })
    const { body } = await json(
      await Lnurl(
        createNextRequest(`/api/withdraw-links/lnurl/${token}`),
        createParamsPromise({ token })
      )
    )
    expect(body).toEqual({
      tag: 'withdrawRequest',
      callback: 'https://w.example/api/withdraw-links/lnurl/cb',
      k1: token,
      minWithdrawable: 2_100_000,
      maxWithdrawable: 2_100_000,
      defaultDescription: 'LaWallet withdraw link'
    })
  })

  it.each([
    ['expired', { expiresAt: new Date(Date.now() - 1) }],
    ['claimed', { status: 'PAID', paymentHash: 'a'.repeat(64) }]
  ])(
    'answers LUD-03 ERROR with HTTP 200 when %s',
    async (_label, overrides) => {
      const { token } = linkWithToken(overrides)
      const res = await Lnurl(
        createNextRequest(`/api/withdraw-links/lnurl/${token}`),
        createParamsPromise({ token })
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        status: 'ERROR',
        reason: expect.any(String)
      })
    }
  )

  it('callback answers OK for paid and in-flight claims, ERROR otherwise', async () => {
    const callback = (k1: string, pr: string) =>
      Callback(
        createNextRequest('/api/withdraw-links/lnurl/cb', {
          searchParams: { k1, pr }
        })
      )

    const paid = linkWithToken()
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValueOnce({ preimage: inv.preimage })
    expect(await (await callback(paid.token, inv.bolt11)).json()).toEqual({
      status: 'OK'
    })
    expect(paid.store.row.status).toBe('PAID')

    const inflight = linkWithToken()
    driver.payInvoice.mockRejectedValueOnce(new Error('timeout'))
    expect(
      await (await callback(inflight.token, signedInvoice().bolt11)).json()
    ).toEqual({ status: 'OK' })
    expect(inflight.store.row.status).toBe('PENDING')

    const bad = await callback(
      linkWithToken().token,
      signedInvoice({ sats: 5 }).bolt11
    )
    expect(bad.status).toBe(200)
    expect(await bad.json()).toMatchObject({ status: 'ERROR' })
    expect(driver.payInvoice).toHaveBeenCalledTimes(2)
  })

  describe('POST /claim/{token}', () => {
    const claim = (token: string, body: unknown) =>
      Claim(
        createNextRequest(`/api/withdraw-links/claim/${token}`, {
          method: 'POST',
          body
        }),
        createParamsPromise({ token })
      )

    it('pays a pasted invoice', async () => {
      const { token, store } = linkWithToken()
      const inv = signedInvoice()
      driver.payInvoice.mockResolvedValueOnce({ preimage: inv.preimage })
      const res = await json(
        await claim(token, { method: 'invoice', invoice: inv.bolt11 })
      )
      expect(res).toEqual({ status: 200, body: { status: 'PAID' } })
      expect(store.row.status).toBe('PAID')
    })

    it('fetches an invoice from a Lightning Address', async () => {
      const { token, store } = linkWithToken()
      const inv = signedInvoice()
      vi.mocked(fetchDestinationMetadata).mockResolvedValue({
        minSendable: 1000,
        maxSendable: 10_000_000
      } as never)
      vi.mocked(requestDestinationInvoice).mockResolvedValue({
        bolt11: inv.bolt11
      } as never)
      driver.payInvoice.mockResolvedValueOnce({ preimage: inv.preimage })

      const res = await json(
        await claim(token, { method: 'address', address: 'Alice@Example.com' })
      )
      expect(res.body).toEqual({ status: 'PAID' })
      expect(fetchDestinationMetadata).toHaveBeenCalledWith('alice@example.com')
      expect(requestDestinationInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ amountMsats: 1_000_000 })
      )
      expect(store.row.status).toBe('PAID')
    })

    it('pays into the signed-in claimer’s own wallet, never the source', async () => {
      const { token } = linkWithToken()
      signIn(null)
      expect((await claim(token, { method: 'wallet' })).status).toBe(401)

      signIn('claimer')
      vi.mocked(resolveClaimWallet).mockResolvedValueOnce(SOURCE.id)
      expect(
        await json(await claim(token, { method: 'wallet' }))
      ).toMatchObject({
        status: 400,
        body: { error: { code: 'SAME_WALLET' } }
      })

      const own = createRemoteWalletFixture({
        id: 'claimer-wallet',
        userId: 'claimer'
      })
      vi.mocked(prismaMock.remoteWallet.findUnique).mockImplementation((async ({
        where
      }: {
        where: { id: string }
      }) => (where.id === SOURCE.id ? SOURCE : own)) as never)
      vi.mocked(resolveClaimWallet).mockResolvedValueOnce(own.id)
      const inv = signedInvoice()
      driver.makeInvoice.mockResolvedValueOnce({ bolt11: inv.bolt11 })
      driver.payInvoice.mockResolvedValueOnce({ preimage: inv.preimage })
      expect(
        (await json(await claim(token, { method: 'wallet', walletId: own.id })))
          .body
      ).toEqual({
        status: 'PAID'
      })
      expect(resolveClaimWallet).toHaveBeenLastCalledWith({
        userId: 'claimer',
        explicitWalletId: own.id
      })
      expect(driver.makeInvoice).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ amountSats: 1000 })
      )
    })

    it('refuses a second claim and never logs the bearer token', async () => {
      const { token } = linkWithToken()
      const inv = signedInvoice()
      driver.payInvoice.mockResolvedValueOnce({ preimage: inv.preimage })
      await claim(token, { method: 'invoice', invoice: inv.bolt11 })

      const second = await json(
        await claim(token, {
          method: 'invoice',
          invoice: signedInvoice().bolt11
        })
      )
      expect(second).toMatchObject({
        status: 409,
        body: { error: { code: 'ALREADY_CLAIMED' } }
      })
      await Lnurl(
        createNextRequest(`/api/withdraw-links/lnurl/${token}`),
        createParamsPromise({ token })
      )
      expect(driver.payInvoice).toHaveBeenCalledTimes(1)

      const sinks = [
        ...Object.values(logger).flatMap(fn => vi.mocked(fn as any).mock.calls),
        ...vi.mocked(logActivity.fireAndForget).mock.calls
      ]
      expect(sinks.length).toBeGreaterThan(0)
      expect(JSON.stringify(sinks)).not.toContain(token)
    })
  })
})

describe('edge cases', () => {
  const createBody = (overrides: Record<string, unknown> = {}) => ({
    remoteWalletId: SOURCE.id,
    amountSats: 1000,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides
  })
  const post = (body: unknown) =>
    Create(createNextRequest('/api/withdraw-links', { method: 'POST', body }))
  const error = async (res: Response) =>
    ((await res.json()) as any).error?.message as string

  it('refuses to create a link a wallet could not honour', async () => {
    signIn(OWNER)
    const tooLong = await post(
      createBody({
        expiresAt: new Date(Date.now() + 400 * 86_400_000).toISOString()
      })
    )
    expect(tooLong.status).toBe(400)

    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValueOnce({
      ...SOURCE,
      status: 'DISABLED'
    } as never)
    const inactive = await post(createBody())
    expect([inactive.status, await error(inactive)]).toEqual([
      400,
      'This wallet is not active'
    ])

    vi.mocked(driverForWallet).mockReturnValueOnce({
      driver: { payInvoice: vi.fn() },
      config: {}
    } as never)
    const noLookup = await post(createBody())
    expect(noLookup.status).toBe(400)
    expect(await error(noLookup)).toMatch(/can't look up payment outcomes/)

    vi.mocked(nwcWalletCanSend).mockResolvedValueOnce(false)
    const receiveOnly = await post(createBody())
    expect(receiveOnly.status).toBe(400)
    expect(await error(receiveOnly)).toMatch(/pay_invoice/)

    expect(prismaMock.withdrawLink.create).not.toHaveBeenCalled()
  })

  it('treats a signed-in caller without an account as not found', async () => {
    vi.mocked(requireUserId).mockRejectedValue(
      new NotFoundError('User not found')
    )
    expect((await List(createNextRequest('/api/withdraw-links'))).status).toBe(
      404
    )
  })

  it('answers unknown tokens without touching a wallet', async () => {
    const token = generateToken()
    const claim = await Claim(
      createNextRequest(`/api/withdraw-links/claim/${token}`, {
        method: 'POST',
        body: { method: 'invoice', invoice: signedInvoice().bolt11 }
      }),
      createParamsPromise({ token })
    )
    expect(claim.status).toBe(404)

    const cb = await Callback(
      createNextRequest('/api/withdraw-links/lnurl/cb', {
        searchParams: { k1: token, pr: signedInvoice().bolt11 }
      })
    )
    expect(await cb.json()).toEqual({
      status: 'ERROR',
      reason: 'This withdraw link does not exist.'
    })
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('never shows a wallet an internal error', async () => {
    vi.mocked(prismaMock.withdrawLink.findUnique).mockRejectedValueOnce(
      new Error('db connection reset at 10.0.0.5')
    )
    const cb = await Callback(
      createNextRequest('/api/withdraw-links/lnurl/cb', {
        searchParams: { k1: generateToken(), pr: signedInvoice().bolt11 }
      })
    )
    expect(cb.status).toBe(200)
    expect(await cb.json()).toEqual({
      status: 'ERROR',
      reason: 'This withdraw link is temporarily unavailable.'
    })
  })
})
