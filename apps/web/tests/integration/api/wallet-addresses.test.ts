import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  AuthenticationError,
  TooManyRequestsError
} from '@/types/server/errors'

// The LNURL SSRF guard resolves hosts before fetching; keep tests off real DNS.
vi.mock('node:dns/promises', () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  return { lookup, default: { lookup } }
})
// The probe's requests leave on a pinned socket; answer them from `fetch`.
vi.mock('node:https', async importOriginal =>
  (await import('@/tests/helpers/https-from-fetch')).httpsFromFetchStub(
    importOriginal
  )
)

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { lnurlProbe: {} }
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

vi.mock('@/lib/auth/unified-auth', async () => {
  // `authHasPermission` mirrors the real scope-aware helper: a device token's
  // scopes win over the role map.
  const { hasPermission } = await import('@/lib/auth/permissions')
  return {
    authenticate: vi.fn(),
    authHasPermission: (
      auth: { role: string; scopes?: string[] },
      permission: string
    ) =>
      auth.scopes
        ? auth.scopes.includes(permission)
        : hasPermission(auth.role as never, permission as never)
  }
})

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async () => ({}))
}))

vi.mock('@/lib/user', () => ({
  createNewUser: vi.fn()
}))

vi.mock('@/lib/silent-payments', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/silent-payments')>()),
  unpublishBip353: vi.fn(async () => {})
}))

vi.mock('@/lib/proxy/config', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/proxy/config')>()
  return {
    ...actual,
    getActiveProxyConfig: vi.fn(actual.getActiveProxyConfig)
  }
})
vi.mock('@/lib/listener-config', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/listener-config')>()
  return { ...actual, getListenerConfig: vi.fn(actual.getListenerConfig) }
})

import {
  GET as ListGet,
  POST as ListPost
} from '@/app/api/wallet/addresses/route'
import {
  GET as DetailGet,
  PUT as DetailPut,
  DELETE as DetailDelete
} from '@/app/api/wallet/addresses/[username]/route'
import { POST as PrimaryPost } from '@/app/api/wallet/addresses/[username]/primary/route'
import { GET as InvoicesGet } from '@/app/api/wallet/addresses/[username]/invoices/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { eventBus } from '@/lib/events/event-bus'
import { getListenerConfig } from '@/lib/listener-config'
import { getActiveProxyConfig } from '@/lib/proxy/config'
import { getSettings } from '@/lib/settings'
import { createNewUser } from '@/lib/user'
import { unpublishBip353 } from '@/lib/silent-payments'
import { logger } from '@/lib/logger'

const mockPubkey = 'a'.repeat(64)
const otherPubkey = 'b'.repeat(64)

function mockAuth(pubkey = mockPubkey) {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as any,
    method: 'jwt'
  })
}

function mockAuthReject() {
  vi.mocked(authenticate).mockRejectedValue(new AuthenticationError('no auth'))
}

function makeAddress(overrides: Partial<any> = {}) {
  return {
    username: 'alice',
    userId: 'user-1',
    mode: 'CUSTOM_NWC',
    redirect: null,
    remoteWalletId: null,
    isPrimary: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    remoteWallet: null,
    ...overrides
  }
}

/**
 * RemoteWallet row. `mode` is a convenience param that lands in `config`
 * (where the NWC driver + DTO read it); `status` defaults ACTIVE so the
 * derived capability is non-NONE.
 */
function makeWallet(
  overrides: { mode?: string; status?: string } & Record<string, unknown> = {}
) {
  const { mode = 'RECEIVE', status = 'ACTIVE', ...rest } = overrides
  return {
    id: 'wallet-1',
    userId: 'user-1',
    name: 'Wallet',
    type: 'NWC',
    config: { connectionString: 'nostr+walletconnect://abc', mode },
    status,
    isDefault: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...rest
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(getSettings).mockResolvedValue({})
})

// ── GET /api/wallet/addresses ────────────────────────────────────────────────

describe('GET /api/wallet/addresses', () => {
  it('rejects unauthenticated requests', async () => {
    mockAuthReject()
    const res = await ListGet(createNextRequest('/api/wallet/addresses'))
    expect(res.status).toBe(401)
  })

  it('returns the caller\u2019s addresses with derived nwcMode for each', async () => {
    mockAuth()
    const primaryConn = makeWallet({ id: 'conn-primary', mode: 'SEND_RECEIVE' })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      lightningAddresses: [
        // Primary CUSTOM_NWC defines the account primary wallet.
        makeAddress({
          username: 'alice',
          isPrimary: true,
          mode: 'CUSTOM_NWC',
          remoteWalletId: 'conn-primary',
          remoteWallet: primaryConn
        }),
        // CUSTOM_NWC -> derives from the wallet it is bound to.
        makeAddress({
          username: 'bob',
          isPrimary: false,
          mode: 'CUSTOM_NWC',
          remoteWalletId: 'conn-primary',
          remoteWallet: primaryConn
        }),
        // ALIAS -> NONE regardless of connections
        makeAddress({
          username: 'carol',
          isPrimary: false,
          mode: 'ALIAS',
          redirect: 'someone@elsewhere.com'
        }),
        // IDLE -> NONE
        makeAddress({ username: 'dave', isPrimary: false, mode: 'IDLE' })
      ]
    } as any)

    const res = await ListGet(createNextRequest('/api/wallet/addresses'))
    const body: any = await assertResponse(res, 200)
    expect(body).toHaveLength(4)
    expect(body[0]).toMatchObject({
      username: 'alice',
      isPrimary: true,
      nwcMode: 'SEND_RECEIVE'
    })
    expect(body[1]).toMatchObject({
      username: 'bob',
      mode: 'CUSTOM_NWC',
      nwcMode: 'SEND_RECEIVE'
    })
    expect(body[2]).toMatchObject({
      username: 'carol',
      mode: 'ALIAS',
      redirect: 'someone@elsewhere.com',
      nwcMode: 'NONE'
    })
    expect(body[3]).toMatchObject({
      username: 'dave',
      mode: 'IDLE',
      nwcMode: 'NONE'
    })
  })

  it('falls back to NONE when CUSTOM_NWC user has no primary connection', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1',
      lightningAddresses: [
        makeAddress({ username: 'alice', isPrimary: true, mode: 'IDLE' }),
        makeAddress({ username: 'bob', isPrimary: false, mode: 'CUSTOM_NWC' })
      ]
    } as any)

    const res = await ListGet(createNextRequest('/api/wallet/addresses'))
    const body: any = await assertResponse(res, 200)
    expect(body[1].nwcMode).toBe('NONE')
  })
})

// ── POST /api/wallet/addresses ───────────────────────────────────────────────

describe('POST /api/wallet/addresses', () => {
  it('rejects an invalid username format', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'WITH-CAPS' }
      })
    )
    expect(res.status).toBe(400)
  })

  it('rejects usernames longer than 16 chars', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'a'.repeat(17) }
      })
    )
    expect(res.status).toBe(400)
  })

  it('returns 409 when username is taken', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice'
    } as any)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'alice' }
      })
    )
    expect(res.status).toBe(409)
  })

  it('auto-sets the first address as primary', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    // No existing addresses for this user → the new one becomes primary.
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: true }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    const body: any = await assertResponse(res, 201)
    expect(body.username).toBe('bob')
    expect(body.isPrimary).toBe(true)
    expect(prismaMock.lightningAddress.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } })
    )
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // No active default wallet → the new address defaults to IDLE.
        data: expect.objectContaining({
          username: 'bob',
          isPrimary: true,
          mode: 'IDLE'
        })
      })
    )
  })

  it('binds the first address to an ACTIVE wallet as the primary wallet', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({
        username: 'bob',
        isPrimary: true,
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'conn-default',
        remoteWallet: makeWallet({ id: 'conn-default', status: 'ACTIVE' })
      }) as any
    )
    // An ACTIVE wallet exists → the first/primary address owns the binding.
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(
      makeWallet({ id: 'conn-default', status: 'ACTIVE' }) as any
    )

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    await assertResponse(res, 201)
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          mode: 'CUSTOM_NWC',
          remoteWalletId: 'conn-default'
        })
      })
    )
  })

  it('creates a secondary address as non-primary when the user already has one', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    // User already owns an address → the new one must not steal primary.
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(1)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: false }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    const body: any = await assertResponse(res, 201)
    expect(body.isPrimary).toBe(false)
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          username: 'bob',
          userId: 'user-1',
          // No active default wallet mocked → defaults to IDLE.
          mode: 'IDLE',
          isPrimary: false
        })
      })
    )
  })

  it('rejects USER creation when user address registration is disabled', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_user_enabled: 'false'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )

    expect(res.status).toBe(403)
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('lets ADMIN create when user address registration is disabled', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_user_enabled: 'false'
    })
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: mockPubkey,
      role: 'ADMIN' as any,
      method: 'jwt'
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: false }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )

    expect(res.status).toBe(201)
    expect(prismaMock.lightningAddress.create).toHaveBeenCalled()
  })

  it('bootstraps a missing account instead of returning User not found', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)
    vi.mocked(createNewUser).mockResolvedValue({ id: 'user-new' } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({
        username: 'andy',
        userId: 'user-new',
        isPrimary: true
      }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'andy' }
      })
    )
    const body: any = await assertResponse(res, 201)
    expect(createNewUser).toHaveBeenCalledWith(mockPubkey)
    expect(body.username).toBe('andy')
    expect(prismaMock.lightningAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          username: 'andy',
          userId: 'user-new'
        })
      })
    )
  })

  it('bootstraps a missing account, then returns 402 when paid registration applies', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_admin_bypass: 'true'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)
    vi.mocked(createNewUser).mockResolvedValue({ id: 'user-new' } as any)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'andy' }
      })
    )
    const body: any = await assertResponse(res, 402)
    expect(createNewUser).toHaveBeenCalledWith(mockPubkey)
    expect(body.error.code).toBe('PAYMENT_REQUIRED')
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('rejects with 402 when paid registration is on and caller is USER', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_admin_bypass: 'true'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )

    expect(res.status).toBe(402)
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('makes the first address free and charges for the next with registration_first_free', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_first_free: 'true'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: true }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const first = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    await assertResponse(first, 201)

    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(1)
    vi.mocked(prismaMock.lightningAddress.create).mockClear()
    const second = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob2' }
      })
    )
    expect(second.status).toBe(402)
    expect(prismaMock.lightningAddress.create).not.toHaveBeenCalled()
  })

  it('skips paid registration when the caller has a reserved card-activation address', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_admin_bypass: 'true'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue({
      id: 'grant-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: true }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    await assertResponse(res, 201)
    expect(prismaMock.cardActivationBonus.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'grant-1' },
        data: { status: 'REDEEMED' }
      })
    )
  })

  it('skips paid registration for a cardholder with no address and no reserved row', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_admin_bypass: 'true'
    })
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: true }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )
    await assertResponse(res, 201)
    expect(prismaMock.cardActivationBonus.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cardId: 'card-1',
          userId: 'user-1',
          kind: 'FREE_ADDRESS',
          status: 'REDEEMED'
        })
      })
    )
  })

  it('lets ADMIN bypass payment when admin bypass toggle is on', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      registration_ln_enabled: 'true',
      registration_ln_address: 'admin@provider.com',
      registration_admin_bypass: 'true'
    })
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: mockPubkey,
      role: 'ADMIN' as any,
      method: 'jwt'
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.lightningAddress.create).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: false }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)

    const res = await ListPost(
      createNextRequest('/api/wallet/addresses', {
        method: 'POST',
        body: { username: 'bob' }
      })
    )

    expect(res.status).toBe(201)
    expect(prismaMock.lightningAddress.create).toHaveBeenCalled()
  })
})

// ── GET /api/wallet/addresses/[username] ────────────────────────────────────

describe('GET /api/wallet/addresses/[username]', () => {
  it('returns the address plus the user\u2019s selectable wallets', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress() as any
    )
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(
      makeAddress({
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'wallet-1',
        remoteWallet: makeWallet({ id: 'wallet-1', name: 'Primary' })
      }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      makeWallet({ id: 'wallet-1', name: 'Primary', isDefault: true }),
      makeWallet({ id: 'wallet-2', name: 'Secondary', isDefault: false })
    ] as any)

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body.address.username).toBe('alice')
    expect(body.wallets).toHaveLength(2)
    // DTO exposes id/name/type/status/isDefault \u2014 never the secret config.
    expect(body.wallets[0]).toMatchObject({
      id: 'wallet-1',
      name: 'Primary',
      type: 'NWC',
      isDefault: true
    })
    expect(body.wallets[0]).not.toHaveProperty('config')
    expect(body.deferredProxyEnabled).toBe(false)
  })

  it('reports when deferred forwarding is enabled', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress() as any
    )
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue({
      enabled: true
    } as any)

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body.deferredProxyEnabled).toBe(true)
  })

  it('returns 404 when the address belongs to a different user', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ userId: 'someone-else' }) as any
    )

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
  })

  it('lets an admin view another user’s address read-only, without the secret', async () => {
    // Admin (holds ADDRESSES_READ) is a different user than the owner.
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: otherPubkey,
      role: 'ADMIN' as any,
      method: 'jwt'
    })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'admin-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({
        userId: 'user-1',
        mode: 'CUSTOM_NWC',
        user: { pubkey: mockPubkey }
      }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      makeWallet({ id: 'wallet-1', name: 'Primary', isDefault: true })
    ] as any)

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body.isOwner).toBe(false)
    expect(body.ownerPubkey).toBe(mockPubkey)
    // The owner's wallet secret is never surfaced to an admin.
    expect(body.effectiveConnectionString).toBeNull()
    // Non-sensitive wallet summaries are fine; the raw config is not present.
    expect(body.wallets[0]).toMatchObject({ id: 'wallet-1', name: 'Primary' })
    expect(body.wallets[0]).not.toHaveProperty('config')
  })

  it('lists the primary wallet first and the others from the oldest', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress() as any
    )
    const main = makeWallet({
      id: 'main',
      createdAt: new Date('2026-03-01T00:00:00Z')
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(
      makeAddress({ remoteWalletId: 'main', remoteWallet: main }) as any
    )
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      makeWallet({ id: 'new', createdAt: new Date('2026-02-01T00:00:00Z') }),
      main,
      makeWallet({ id: 'old', createdAt: new Date('2026-01-01T00:00:00Z') })
    ] as any)

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const { wallets }: any = await assertResponse(res, 200)

    expect(wallets.map((w: any) => [w.id, w.isDefault])).toEqual([
      ['main', true],
      ['old', false],
      ['new', false]
    ])
  })

  it('does not show a device token the address of its own owner without addresses:read', async () => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: mockPubkey,
      role: 'USER' as any,
      method: 'jwt',
      deviceToken: true,
      scopes: ['cards:write']
    } as any)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ user: { pubkey: mockPubkey } }) as any
    )

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
  })

  it('answers 404 for an address that does not exist', async () => {
    mockAuth()
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/nobody'),
      createParamsPromise({ username: 'nobody' })
    )
    expect(res.status).toBe(404)
  })

  it('still 404s a non-privileged user viewing another user’s address', async () => {
    // Plain USER (no ADDRESSES_READ) must not gain read access to others.
    mockAuth(otherPubkey)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-2'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ userId: 'user-1', user: { pubkey: mockPubkey } }) as any
    )

    const res = await DetailGet(
      createNextRequest('/api/wallet/addresses/alice'),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
  })
})

// ── PUT /api/wallet/addresses/[username] ────────────────────────────────────

describe('PUT /api/wallet/addresses/[username]', () => {
  beforeEach(() => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress() as any
    )
    ;(prismaMock.lightningAddress.update as any).mockImplementation(
      async ({ data }: any) =>
        makeAddress({ ...data, username: 'alice', userId: 'user-1' })
    )
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)
  })

  it('switches mode to ALIAS with redirect', async () => {
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'ALIAS', redirect: 'someone@example.com' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body.mode).toBe('ALIAS')
    expect(body.redirect).toBe('someone@example.com')
  })

  it('saves an alias without probing once the probe budget is spent', async () => {
    const { rateLimit } = await import('@/lib/middleware/rate-limit')
    vi.mocked(rateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Too many requests')
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'ALIAS', redirect: 'someone@example.com' }
      }),
      createParamsPromise({ username: 'alice' })
    )

    await assertResponse(res, 200)
    expect(rateLimit).toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it.each([
    [true, ['addresses:updated', 'users:updated']],
    [false, ['addresses:updated']]
  ])(
    'refreshes the account on screen only for its primary address (%s)',
    async (isPrimary, announced) => {
      const address = makeAddress({ isPrimary })
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        address as any
      )
      vi.mocked(prismaMock.lightningAddress.update).mockResolvedValue(
        address as any
      )

      const res = await DetailPut(
        createNextRequest('/api/wallet/addresses/alice', {
          method: 'PUT',
          body: { mode: 'IDLE' }
        }),
        createParamsPromise({ username: 'alice' })
      )

      expect(res.status).toBe(200)
      expect(
        vi.mocked(eventBus.emit).mock.calls.map(([event]) => event.type)
      ).toEqual(announced)
    }
  )

  describe('deferred proxy', () => {
    const save = (redirect: string) =>
      DetailPut(
        createNextRequest('/api/wallet/addresses/alice', {
          method: 'PUT',
          body: { mode: 'PROXY_ALIAS', redirect }
        }),
        createParamsPromise({ username: 'alice' })
      )
    const listener = {
      enabled: true,
      url: 'http://listener',
      secret: 's'.repeat(32)
    }

    beforeEach(() => {
      vi.mocked(getActiveProxyConfig).mockResolvedValue({
        id: 'default'
      } as any)
      vi.mocked(getListenerConfig).mockResolvedValue(listener as any)
    })

    it('is saved while the proxy and the listener are on', async () => {
      const res = await save('bob@other.example')

      expect(await assertResponse(res, 200)).toMatchObject({
        mode: 'PROXY_ALIAS',
        redirect: 'bob@other.example'
      })
    })

    it.each(['proxy', 'listener'])(
      'is refused while the %s is off',
      async off => {
        if (off === 'proxy')
          vi.mocked(getActiveProxyConfig).mockResolvedValue(null)
        else
          vi.mocked(getListenerConfig).mockResolvedValue({
            ...listener,
            enabled: false
          } as any)

        expect((await save('bob@other.example')).status).toBe(400)
        expect(prismaMock.lightningAddress.update).not.toHaveBeenCalled()
      }
    )
  })

  it('rejects ALIAS without redirect', async () => {
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'ALIAS' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(400)
  })

  it('rejects ALIAS with malformed redirect', async () => {
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'ALIAS', redirect: 'not-a-lightning-address' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(400)
  })

  it('rejects CUSTOM_NWC without remoteWalletId', async () => {
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'CUSTOM_NWC' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(400)
  })

  it('rejects CUSTOM_NWC referencing another user\u2019s connection', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      makeWallet({ userId: 'someone-else' }) as any
    )
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'CUSTOM_NWC', remoteWalletId: 'conn-1' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(400)
  })

  it('accepts CUSTOM_NWC with a valid owned connection', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      makeWallet({ id: 'conn-1', userId: 'user-1' }) as any
    )
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'CUSTOM_NWC', remoteWalletId: 'conn-1' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body.mode).toBe('CUSTOM_NWC')
    expect(body.remoteWalletId).toBe('conn-1')
  })

  it('clears redirect + remoteWalletId when switching to IDLE/CUSTOM_NWC', async () => {
    await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: {
          mode: 'IDLE',
          redirect: 'ignored@x.com',
          remoteWalletId: 'conn-1'
        }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // Switching away from ALIAS also drops the stored probe: it described
        // a destination this address no longer forwards to.
        data: expect.objectContaining({
          mode: 'IDLE',
          redirect: null,
          remoteWalletId: null
        })
      })
    )
  })

  it('returns 404 when address is not owned by caller', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ userId: 'someone-else' }) as any
    )
    const res = await DetailPut(
      createNextRequest('/api/wallet/addresses/alice', {
        method: 'PUT',
        body: { mode: 'IDLE' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
  })
})

// ── DELETE /api/wallet/addresses/[username] ─────────────────────────────────

describe('DELETE /api/wallet/addresses/[username]', () => {
  it('deletes a non-primary address without promoting a survivor', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({
        username: 'bob',
        isPrimary: false,
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'wallet-1'
      }) as any
    )

    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/bob', { method: 'DELETE' }),
      createParamsPromise({ username: 'bob' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body).toEqual({ success: true, username: 'bob' })
    expect(prismaMock.lightningAddress.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'bob' } })
    )
    // No primary was removed → no survivor lookup or promotion.
    expect(prismaMock.lightningAddress.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.lightningAddress.update).not.toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'addresses:updated' })
    )
  })

  it('promotes the oldest survivor when deleting the primary', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ username: 'alice', isPrimary: true }) as any
    )
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(
      makeAddress({ username: 'bob', isPrimary: false }) as any
    )

    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/alice', { method: 'DELETE' }),
      createParamsPromise({ username: 'alice' })
    )
    await assertResponse(res, 200)

    // Oldest remaining address is looked up and promoted to primary.
    expect(prismaMock.lightningAddress.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', username: { not: 'alice' } },
        orderBy: { createdAt: 'asc' }
      })
    )
    expect(prismaMock.lightningAddress.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'alice' } })
    )
    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { username: 'bob' },
        // Promotion only moves the flag now; the address keeps its own binding.
        data: { isPrimary: true }
      })
    )
  })

  it('deletes the primary without promotion when no survivors remain', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ username: 'alice', isPrimary: true }) as any
    )
    // No other address owned by the user.
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)

    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/alice', { method: 'DELETE' }),
      createParamsPromise({ username: 'alice' })
    )
    await assertResponse(res, 200)
    expect(prismaMock.lightningAddress.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'alice' } })
    )
    expect(prismaMock.lightningAddress.update).not.toHaveBeenCalled()
  })

  it('removes the BIP-353 record, logging a failed cleanup', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({
        isPrimary: false,
        silentPaymentAddress: 'sp1qexample'
      }) as any
    )
    vi.mocked(unpublishBip353).mockRejectedValueOnce(new Error('dns down'))

    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/alice', { method: 'DELETE' }),
      createParamsPromise({ username: 'alice' })
    )
    await new Promise(r => setTimeout(r, 0))
    await assertResponse(res, 200)
    expect(unpublishBip353).toHaveBeenCalledWith('alice')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice' }),
      'BIP-353 record cleanup failed'
    )
  })

  it('returns 404 when the address is not owned by caller', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ userId: 'someone-else' }) as any
    )

    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/alice', { method: 'DELETE' }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.lightningAddress.delete).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated requests', async () => {
    mockAuthReject()
    const res = await DetailDelete(
      createNextRequest('/api/wallet/addresses/alice', { method: 'DELETE' }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(401)
  })
})

// ── POST /api/wallet/addresses/[username]/primary ───────────────────────────

describe('POST /api/wallet/addresses/[username]/primary', () => {
  it('clears existing primary then promotes the target atomically', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({
        username: 'bob',
        isPrimary: false,
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'wallet-1'
      }) as any
    )

    const res = await PrimaryPost(
      createNextRequest('/api/wallet/addresses/bob/primary', {
        method: 'POST'
      }),
      createParamsPromise({ username: 'bob' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body).toEqual({ success: true, username: 'bob' })

    // The transaction is two steps in order: clear all then promote one.
    expect(prismaMock.$transaction).toHaveBeenCalled()
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', isPrimary: true },
        data: { isPrimary: false }
      })
    )
    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { username: 'bob' },
        data: { isPrimary: true }
      })
    )
  })

  it('promotion only moves the primary flag — the binding is already explicit', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({
        username: 'bob',
        isPrimary: false,
        mode: 'CUSTOM_NWC'
      }) as any
    )
    vi.mocked(prismaMock.lightningAddress.findFirst)
      .mockResolvedValueOnce({
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'wallet-primary'
      } as never)
      .mockResolvedValueOnce({
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'wallet-primary'
      } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    const res = await PrimaryPost(
      createNextRequest('/api/wallet/addresses/bob/primary', {
        method: 'POST'
      }),
      createParamsPromise({ username: 'bob' })
    )
    await assertResponse(res, 200)

    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { username: 'bob' },
        data: { isPrimary: true }
      })
    )
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        isDefault: true,
        id: { not: 'wallet-primary' }
      },
      data: { isDefault: false }
    })
  })

  it('returns 404 when address is not owned by caller', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
      makeAddress({ userId: otherPubkey }) as any
    )

    const res = await PrimaryPost(
      createNextRequest('/api/wallet/addresses/alice/primary', {
        method: 'POST'
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
  })

  it('rejects unauthenticated requests', async () => {
    mockAuthReject()
    const res = await PrimaryPost(
      createNextRequest('/api/wallet/addresses/alice/primary', {
        method: 'POST'
      }),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(401)
  })
})

// ── GET /api/wallet/addresses/[username]/invoices ───────────────────────────

describe('GET /api/wallet/addresses/[username]/invoices', () => {
  function makeInvoice(overrides: Partial<any> = {}) {
    return {
      id: 'inv-1',
      amountSats: 1000,
      amountMsats: BigInt(1_000_000),
      bolt11: 'lnbc1incoming',
      description: 'Payment to @alice',
      status: 'PENDING',
      metadata: { username: 'alice' },
      paymentHash: 'c'.repeat(64),
      createdAt: new Date('2026-02-01T00:00:00Z'),
      paidAt: null,
      expiresAt: new Date('2026-02-01T01:00:00Z'),
      proxyPayment: null,
      ...overrides
    }
  }

  it('returns the caller-owned address invoices, newest first', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      userId: 'user-1'
    } as any)
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      makeInvoice({
        id: 'inv-paid',
        status: 'PAID',
        paidAt: new Date('2026-02-05')
      }),
      makeInvoice({
        id: 'inv-pending',
        metadata: { username: 'alice', comment: 'thanks' }
      })
    ] as any)

    const res = await InvoicesGet(
      createNextRequest('/api/wallet/addresses/alice/invoices'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.invoices).toHaveLength(2)
    expect(body.invoices[0].id).toBe('inv-paid')
    expect(body.invoices[1].comment).toBe('thanks')
    // Confirm the Postgres-side scoping is applied — userId + purpose +
    // JSON-path filter on metadata.username — so users can't read another
    // address's invoices by swapping the URL segment.
    expect(prismaMock.invoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: 'user-1',
          purpose: 'LUD16_PAYMENT',
          metadata: { path: ['username'], equals: 'alice' }
        },
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
        take: 20
      })
    )
  })

  it('includes the full proxy payment and destination invoice details', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      userId: 'user-1'
    } as any)
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      makeInvoice({
        status: 'PAID',
        amountSats: 10,
        amountMsats: BigInt(10_000),
        paidAt: new Date('2026-02-01T00:01:00Z'),
        proxyPayment: {
          id: 'proxy-payment-1',
          status: 'COMPLETED',
          destination: 'bob@example.com',
          feeBps: 50,
          grossAmountMsats: BigInt(10_000),
          serviceFeeMsats: BigInt(50),
          destinationAmountMsats: BigInt(9_950),
          forwardedAmountMsats: BigInt(9_950),
          routingFeeMsats: BigInt(2),
          sourcePaidAt: new Date('2026-02-01T00:01:00Z'),
          forwardedAt: new Date('2026-02-01T00:02:00Z'),
          receiptEventId: 'receipt-event-1',
          receiptPublishedAt: new Date('2026-02-01T00:03:00Z'),
          retryCount: 0,
          nextRetryAt: new Date('2026-02-01T00:04:00Z'),
          leaseExpiresAt: null,
          lastError: null,
          createdAt: new Date('2026-02-01T00:00:00Z'),
          updatedAt: new Date('2026-02-01T00:03:00Z'),
          _count: { attempts: 1 },
          attempts: [
            {
              id: 'attempt-1',
              attemptNo: 1,
              requestId: 'request-1',
              bolt11: 'lnbc1destination',
              paymentHash: 'd'.repeat(64),
              amountMsats: BigInt(9_950),
              status: 'SUCCEEDED',
              routingFeeMsats: BigInt(2),
              errorCode: null,
              errorMessage: null,
              expiresAt: new Date('2026-02-01T01:00:00Z'),
              createdAt: new Date('2026-02-01T00:01:30Z'),
              updatedAt: new Date('2026-02-01T00:02:00Z'),
              resolvedAt: new Date('2026-02-01T00:02:00Z')
            }
          ]
        }
      })
    ] as any)

    const res = await InvoicesGet(
      createNextRequest('/api/wallet/addresses/alice/invoices'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.invoices[0]).toMatchObject({
      amountMsats: '10000',
      bolt11: 'lnbc1incoming',
      proxy: {
        status: 'COMPLETED',
        destination: 'bob@example.com',
        grossAmountMsats: '10000',
        serviceFeeMsats: '50',
        destinationAmountMsats: '9950',
        routingFeeMsats: '2',
        nextRetryAt: '2026-02-01T00:04:00.000Z',
        attemptCount: 1,
        attempts: [
          {
            requestId: 'request-1',
            bolt11: 'lnbc1destination',
            paymentHash: 'd'.repeat(64),
            amountMsats: '9950',
            status: 'SUCCEEDED',
            updatedAt: '2026-02-01T00:02:00.000Z'
          }
        ]
      }
    })
    expect(body.invoices[0].proxy).not.toHaveProperty('sourcePreimage')
    expect(body.invoices[0].proxy.attempts[0]).not.toHaveProperty('preimage')
  })

  it('returns an empty list when the address has no invoices yet', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      userId: 'user-1'
    } as any)
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([])

    const res = await InvoicesGet(
      createNextRequest('/api/wallet/addresses/alice/invoices'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)
    expect(body).toEqual({ invoices: [] })
  })

  it('404s when the address is owned by another user', async () => {
    mockAuth()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      id: 'user-1'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      // Address belongs to a different user — same opaque 404 as the
      // detail route so we don't leak address existence.
      userId: 'user-2'
    } as any)

    const res = await InvoicesGet(
      createNextRequest('/api/wallet/addresses/alice/invoices'),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.invoice.findMany).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated callers', async () => {
    mockAuthReject()
    const res = await InvoicesGet(
      createNextRequest('/api/wallet/addresses/alice/invoices'),
      createParamsPromise({ username: 'alice' })
    )
    expect(res.status).toBe(401)
  })
})
