import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    jwt: { secret: 'a'.repeat(48), enabled: true },
    maintenance: { enabled: false },
    isDevelopment: false,
    isTest: true
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn,
  getCurrentReqId: vi.fn(() => undefined)
}))

// Keep the real scope-aware permission check; only the credential is faked.
vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<typeof import('@/lib/auth/unified-auth')>()),
  authenticate: vi.fn()
}))

vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn()
}))

import { GET } from '@/app/api/users/[userId]/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { Permission, Role } from '@/lib/auth/permissions'

const OWNER_PUBKEY = 'a'.repeat(64)
const USER_ROW = {
  id: 'user-1',
  pubkey: OWNER_PUBKEY,
  role: 'USER',
  relays: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  lightningAddresses: []
}

function callGet(userId = 'user-1') {
  return GET(
    createNextRequest(`/api/users/${userId}`),
    createParamsPromise({ userId }) as any
  )
}

const DAY = new Date('2026-01-02T00:00:00Z')
const SECRET = 'nostr+walletconnect://wallet?secret=do-not-show'

function addressRow(overrides: Record<string, unknown> = {}) {
  return {
    username: 'alice',
    userId: 'user-1',
    mode: 'CUSTOM_NWC',
    redirect: null,
    remoteWalletId: 'w-1',
    remoteWallet: {
      id: 'w-1',
      name: 'Main wallet',
      status: 'ACTIVE',
      config: { mode: 'SEND_RECEIVE', connectionString: SECRET }
    },
    isPrimary: true,
    silentPaymentAddress: null,
    bolt12Offer: null,
    usdtPolygonAddress: null,
    createdAt: DAY,
    updatedAt: DAY,
    ...overrides
  }
}

function signedInAs(role: Role, pubkey = OWNER_PUBKEY) {
  vi.mocked(authenticate).mockResolvedValue({ pubkey, role, method: 'jwt' })
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(prismaMock.user.findUnique).mockResolvedValue(USER_ROW as any)
  vi.mocked(prismaMock.invoice.count).mockResolvedValue(0)
  vi.mocked(prismaMock.invoice.aggregate).mockResolvedValue({
    _sum: { amountSats: null },
    _count: 0
  } as any)
  vi.mocked(resolveAccountByPubkey).mockResolvedValue({ id: 'user-1' } as any)
})

describe('GET /api/users/[userId]', () => {
  it('lets a session read its own profile without USERS_READ', async () => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: OWNER_PUBKEY,
      role: Role.USER,
      method: 'jwt'
    })

    const res = await callGet()

    expect(res.status).toBe(200)
    expect(authenticate).toHaveBeenCalledWith(expect.anything(), {
      allowDeviceToken: true
    })
  })

  // A device token is admitted only through its delegated scopes: holding
  // the owner's pubkey must not make it "self".
  it("refuses a device token for the owner's own profile without users:read", async () => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: OWNER_PUBKEY,
      role: Role.USER,
      method: 'jwt',
      scopes: [Permission.CARDS_WRITE],
      deviceToken: true
    })

    const res = await callGet()

    expect(res.status).toBe(403)
  })

  it('lets a device token delegated users:read read the profile', async () => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: OWNER_PUBKEY,
      role: Role.USER,
      method: 'jwt',
      scopes: [Permission.USERS_READ],
      deviceToken: true
    })

    const res = await callGet()

    expect(res.status).toBe(200)
  })

  it('describes each address by its own wallet, and never shows the connection of that wallet', async () => {
    signedInAs(Role.USER)
    const disabled = {
      ...addressRow().remoteWallet,
      id: 'w-2',
      name: 'Old wallet',
      status: 'DISABLED'
    }
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      ...USER_ROW,
      lightningAddresses: [
        addressRow(),
        addressRow({
          username: 'shop',
          isPrimary: false,
          remoteWalletId: 'w-2',
          remoteWallet: disabled
        }),
        addressRow({
          username: 'tips',
          isPrimary: false,
          mode: 'ALIAS',
          redirect: 'bob@other.example',
          remoteWalletId: null,
          remoteWallet: null
        })
      ]
    } as any)

    const res = await callGet()
    const text = await res.text()

    expect(JSON.parse(text).addresses).toEqual([
      {
        username: 'alice',
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: 'w-1',
        remoteWalletName: 'Main wallet',
        isPrimary: true,
        nwcMode: 'SEND_RECEIVE',
        silentPaymentAddress: null,
        bolt12Offer: null,
        usdtPolygonAddress: null,
        createdAt: DAY.toISOString(),
        updatedAt: DAY.toISOString()
      },
      expect.objectContaining({
        username: 'shop',
        remoteWalletName: 'Old wallet',
        nwcMode: 'NONE'
      }),
      expect.objectContaining({
        username: 'tips',
        mode: 'ALIAS',
        redirect: 'bob@other.example',
        remoteWalletName: null,
        nwcMode: 'NONE'
      })
    ])
    expect(text).not.toContain(SECRET)
  })

  it('reports what the user was paid, and zero when nothing was', async () => {
    signedInAs(Role.USER)
    expect((await (await callGet()).json()).transactions).toEqual({
      total: 0,
      paid: 0,
      paidSats: 0
    })

    vi.mocked(prismaMock.invoice.count).mockResolvedValue(5)
    vi.mocked(prismaMock.invoice.aggregate).mockResolvedValue({
      _sum: { amountSats: 2100 },
      _count: 3
    } as any)

    expect((await (await callGet()).json()).transactions).toEqual({
      total: 5,
      paid: 3,
      paidSats: 2100
    })
  })

  it.each([
    ['a stored list', '["wss://a.example",7,"wss://b.example"]', 2],
    ['text that is not JSON', 'wss://a.example', 0],
    ['something other than a list', '{"a":1}', 0]
  ])('answers with the relays of %s', async (_, relays, count) => {
    signedInAs(Role.USER)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      ...USER_ROW,
      relays
    } as any)

    const { relays: listed } = await (await callGet()).json()

    expect(listed).toEqual(
      ['wss://a.example', 'wss://b.example'].slice(0, count)
    )
  })

  it('finds the account behind a public key, whatever its case', async () => {
    signedInAs(Role.USER)

    const res = await callGet('A'.repeat(64))

    expect((await res.json()).id).toBe('user-1')
    expect(resolveAccountByPubkey).toHaveBeenCalledWith(OWNER_PUBKEY)
    expect(
      vi.mocked(prismaMock.user.findUnique).mock.calls[0][0].where
    ).toEqual({ id: 'user-1' })
  })

  it('answers 404 for a public key without an account and for an unknown id', async () => {
    signedInAs(Role.ADMIN)
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)

    expect((await callGet('b'.repeat(64))).status).toBe(404)
    expect((await callGet('nobody')).status).toBe(404)
  })

  it('shows another user only to a role that may read users', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'user-2'
    } as any)

    signedInAs(Role.USER, 'b'.repeat(64))
    expect((await callGet()).status).toBe(403)

    signedInAs(Role.OPERATOR, 'b'.repeat(64))
    expect((await callGet()).status).toBe(200)
  })
})
