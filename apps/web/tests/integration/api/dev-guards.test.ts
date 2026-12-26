import { createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthorizationError, NotFoundError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

// What these tests protect: the dev-only routes wipe the database, mint
// sessions for arbitrary pubkeys and fabricate vouchers. A deployment that
// answers any of them without the explicit opt-in is compromised, so each one
// must refuse BEFORE authenticating or touching the database.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    jwt: { enabled: true, secret: 'x'.repeat(40) },
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(),
  authenticateWithRole: vi.fn()
}))
vi.mock('@/lib/auth/resolve-role', () => ({ resolveRole: vi.fn() }))
// The voucher route resolves its caller through `requireUserId`; the lookup it
// is built from is mocked as well, so either wiring answers the same.
vi.mock('@/lib/auth/account', () => ({
  requireUserId: vi.fn(),
  resolveAccountByPubkey: vi.fn()
}))
vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'https://wallet.test')
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))

import { POST as reset } from '@/app/api/dev/reset/route'
import { POST as impersonate } from '@/app/api/dev/impersonate/route'
import { POST as mintVoucher } from '@/app/api/dev/vouchers/route'
import { GET as couponClaim } from '@/app/api/dev/coupons/claim/route'
import { POST as couponRefresh } from '@/app/api/dev/coupons/refresh/route'
import { authenticate, authenticateWithRole } from '@/lib/auth/unified-auth'
import { resolveRole } from '@/lib/auth/resolve-role'
import { requireUserId, resolveAccountByPubkey } from '@/lib/auth/account'
import { eventBus } from '@/lib/events/event-bus'

const ADMIN = 'a'.repeat(64)
const TARGET = 'b'.repeat(64)

function enableDevRoutes() {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('ENABLE_DEV_ROUTES', 'true')
}

const SECRET = 'x'.repeat(40)

/** The claims of a token, once its signature is checked. */
async function verifiedPayload(jwt: string): Promise<any> {
  const [head, claims, signature] = jwt.split('.')
  expect(signature).toBe(
    createHmac('sha256', SECRET).update(`${head}.${claims}`).digest('base64url')
  )
  return JSON.parse(Buffer.from(claims, 'base64url').toString())
}

const calls = {
  // The handler declares no parameters; the wrapper still reads the request.
  reset: () =>
    (reset as (request: Request) => Promise<Response>)(
      createNextRequest('/api/dev/reset', { method: 'POST' })
    ),
  impersonate: (body: unknown = { pubkey: TARGET }) =>
    impersonate(
      createNextRequest('/api/dev/impersonate', { method: 'POST', body })
    ),
  mintVoucher: () =>
    mintVoucher(createNextRequest('/api/dev/vouchers', { method: 'POST' })),
  couponClaim: (nonce?: string) =>
    couponClaim(
      createNextRequest('/api/dev/coupons/claim', {
        searchParams: nonce ? { nonce } : {}
      })
    ),
  couponRefresh: (nonce = 'n', key: string | null = 'k') =>
    couponRefresh(
      createNextRequest('/api/dev/coupons/refresh', {
        method: 'POST',
        body: { nonce },
        headers: key ? { 'idempotency-key': key } : {}
      })
    )
}

/** The nonce of a coupon the dev service really issued. */
async function mintedNonce() {
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({
    id: 'user-1'
  } as never)
  vi.mocked(requireUserId).mockResolvedValue('user-1')
  vi.mocked(prismaMock.voucher.create).mockResolvedValue({
    id: 'v',
    name: 'n'
  } as never)
  await calls.mintVoucher()
  const { data } = vi.mocked(prismaMock.voucher.create).mock.calls[0][0] as any
  return data.nonce as string
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(authenticateWithRole).mockResolvedValue({
    pubkey: ADMIN,
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: ADMIN,
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('dev routes without the opt-in', () => {
  const routes = Object.entries(calls) as [string, () => Promise<Response>][]
  const environments = [
    ['production with the flag set', 'production', 'true'],
    ['development without the flag', 'development', ''],
    ['development with a truthy-looking flag', 'development', '1']
  ] as const

  describe.each(environments)('%s', (_label, nodeEnv, flag) => {
    it.each(routes)('%s answers 404 and does nothing', async (_name, call) => {
      vi.stubEnv('NODE_ENV', nodeEnv)
      vi.stubEnv('ENABLE_DEV_ROUTES', flag)

      const res = await call()

      expect(res.status).toBe(404)
      expect(authenticate).not.toHaveBeenCalled()
      expect(requireUserId).not.toHaveBeenCalled()
      expect(authenticateWithRole).not.toHaveBeenCalled()
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(prismaMock.user.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.settings.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.voucher.create).not.toHaveBeenCalled()
    })

    // With a nonce the service never issued, the coupon routes answer 404 on
    // their own, guard or no guard.
    it.each([
      ['couponClaim', (nonce: string) => calls.couponClaim(nonce)],
      ['couponRefresh', (nonce: string) => calls.couponRefresh(nonce)]
    ])('%s refuses a coupon that exists', async (_name, call) => {
      enableDevRoutes()
      const nonce = await mintedNonce()
      vi.stubEnv('NODE_ENV', nodeEnv)
      vi.stubEnv('ENABLE_DEV_ROUTES', flag)

      expect((await call(nonce)).status).toBe(404)
    })
  })
})

describe('POST /api/dev/reset', () => {
  it('wipes the listed tables at once when dev routes are enabled', async () => {
    enableDevRoutes()

    const body: any = await assertResponse(await calls.reset(), 200)

    expect(body).toEqual({ ok: true })
    expect(prismaMock.$transaction).toHaveBeenCalledOnce()
    for (const table of [
      'activityLog',
      'invoice',
      'card',
      'ntag424',
      'lightningAddress',
      'remoteWallet',
      'cardDesign',
      'user',
      'settings'
    ] as const)
      expect(prismaMock[table].deleteMany, table).toHaveBeenCalledOnce()
  })
})

describe('POST /api/dev/impersonate', () => {
  it('mints a session for the target with the role the database gives it', async () => {
    enableDevRoutes()
    vi.mocked(resolveRole).mockResolvedValue(Role.USER)

    const body: any = await assertResponse(await calls.impersonate(), 200)

    expect(body).toMatchObject({ type: 'Bearer', pubkey: TARGET, role: 'USER' })
    const payload = await verifiedPayload(body.token)
    // The caller is an admin; the minted session must not inherit that.
    expect(payload.pubkey).toBe(TARGET)
    expect(payload.role).toBe('USER')
    expect(payload.permissions).not.toContain('settings:write')
    expect(payload.iss).toBe('lawallet-nwc')
    expect(payload.aud).toBe('lawallet-users')
    expect(payload.exp - payload.iat).toBe(12 * 60 * 60)
  })

  it('requires an admin caller', async () => {
    enableDevRoutes()

    await calls.impersonate()

    expect(authenticateWithRole).toHaveBeenCalledWith(
      expect.anything(),
      Role.ADMIN
    )
  })

  it('mints nothing for a caller who is not an admin', async () => {
    enableDevRoutes()
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await calls.impersonate()

    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('token')
    expect(resolveRole).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing pubkey', {}],
    ['a blank pubkey', { pubkey: '   ' }],
    ['a non-string pubkey', { pubkey: 42 }]
  ])('rejects %s', async (_label, body) => {
    enableDevRoutes()

    const res = await calls.impersonate(body)

    expect(res.status).toBe(400)
    expect(resolveRole).not.toHaveBeenCalled()
  })
})

describe('POST /api/dev/vouchers', () => {
  it('deposits a voucher for the caller and tells open tabs', async () => {
    enableDevRoutes()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'user-1'
    } as never)
    vi.mocked(requireUserId).mockResolvedValue('user-1')
    vi.mocked(prismaMock.voucher.create).mockImplementation((({
      data
    }: {
      data: { name: string }
    }) => Promise.resolve({ id: 'voucher-1', name: data.name })) as never)

    const body: any = await assertResponse(await calls.mintVoucher(), 201)

    expect(body.id).toBe('voucher-1')
    expect(body.name).toBeTruthy()
    const { data } = vi.mocked(prismaMock.voucher.create).mock
      .calls[0][0] as any
    expect(data.userId).toBe('user-1')
    // The stored voucher must point back at this instance's own stub service.
    expect(data.claimUrl).toBe('https://wallet.test/api/dev/coupons/claim')
    expect(data.refreshUrl).toBe('https://wallet.test/api/dev/coupons/refresh')
    expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vouchers:updated' })
    )
  })

  it('answers 404 for a caller with no account and creates nothing', async () => {
    enableDevRoutes()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(requireUserId).mockRejectedValue(new NotFoundError())

    const res = await calls.mintVoucher()

    expect(res.status).toBe(404)
    expect(prismaMock.voucher.create).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})

describe('dev coupon service', () => {
  it('previews a minted coupon by nonce', async () => {
    enableDevRoutes()
    const nonce = await mintedNonce()

    const body: any = await assertResponse(await calls.couponClaim(nonce), 200)

    expect(body.nonce).toBe(nonce)
    expect(body.status).toBeTruthy()
    expect(body.expiresAt).toBeGreaterThan(Date.now() / 1000)
  })

  it('rejects a preview without a nonce', async () => {
    enableDevRoutes()

    expect((await calls.couponClaim()).status).toBe(400)
  })

  it('answers 404 for a nonce it never minted', async () => {
    enableDevRoutes()

    expect((await calls.couponClaim('never-minted')).status).toBe(404)
  })

  it('refuses a refresh without an idempotency key', async () => {
    enableDevRoutes()
    const nonce = await mintedNonce()

    expect((await calls.couponRefresh(nonce, null)).status).toBe(400)
  })

  it('refreshes once and replays the same answer for the same key', async () => {
    enableDevRoutes()
    const nonce = await mintedNonce()

    const first = await calls.couponRefresh(nonce, 'key-1')
    const replay = await calls.couponRefresh(nonce, 'key-1')

    expect(first.status).toBe(201)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(await first.json())
  })

  it('does not refresh a nonce it never minted', async () => {
    enableDevRoutes()

    expect((await calls.couponRefresh('never-minted', 'key-1')).status).toBe(
      404
    )
  })

  it('refuses a second refresh of a burned nonce under another key', async () => {
    enableDevRoutes()
    const nonce = await mintedNonce()
    await calls.couponRefresh(nonce, 'key-1')

    expect((await calls.couponRefresh(nonce, 'key-2')).status).toBe(409)
  })
})
