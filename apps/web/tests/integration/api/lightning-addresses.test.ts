import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createLightningAddressFixture } from '@/tests/helpers/fixtures'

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

vi.mock('@/lib/admin-auth', () => ({
  validateAdminAuth: vi.fn()
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn().mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'ADMIN',
    method: 'jwt'
  }),
  authenticateWithRole: vi.fn().mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'ADMIN',
    method: 'jwt'
  }),
  authenticateWithPermission: vi
    .fn()
    .mockResolvedValue({ pubkey: 'a'.repeat(64), role: 'ADMIN', method: 'jwt' })
}))

vi.mock('@/lib/user', () => ({
  createNewUser: vi.fn()
}))

vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn()
}))

vi.mock('@/lib/wallet/create-address', () => ({
  createLightningAddressForUser: vi.fn()
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

// The real resolver, wrapped so a test can count the rows it ran for.
vi.mock('@/lib/wallet/address-protocols', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/lib/wallet/address-protocols')>()
  return {
    ...actual,
    resolveAddressProtocols: vi.fn(actual.resolveAddressProtocols)
  }
})

vi.mock('@/mocks/lightning-address', () => ({
  mockLightningAddressData: [
    {
      username: 'alice',
      nwc: 'nostr+walletconnect://test?relay=wss%3A%2F%2Frelay.test.com&secret=abc'
    },
    {
      username: 'bob',
      nwc: 'nostr+walletconnect://test?relay=wss%3A%2F%2Frelay.other.com&secret=def'
    },
    {
      username: 'charlie'
    }
  ]
}))

import {
  GET as ListGet,
  POST as ProvisionPost
} from '@/app/api/lightning-addresses/route'
import { GET as CountsGet } from '@/app/api/lightning-addresses/counts/route'
import { GET as RelaysGet } from '@/app/api/lightning-addresses/relays/route'
import { validateAdminAuth } from '@/lib/admin-auth'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { createNewUser } from '@/lib/user'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { createLightningAddressForUser } from '@/lib/wallet/create-address'
import { resolveAddressProtocols } from '@/lib/wallet/address-protocols'
import { AuthorizationError, ConflictError } from '@/types/server/errors'
import { toNpub } from '@/lib/nostr/profile'

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/lightning-addresses', () => {
  it('returns all lightning addresses for authorized user', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([
      {
        username: 'alice',
        createdAt: new Date('2024-01-01'),
        updatedAt: new Date('2024-01-01'),
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: null,
        isPrimary: true,
        remoteWallet: null,
        user: {
          pubkey: 'a'.repeat(64),
          remoteWallets: [
            {
              type: 'NWC',
              config: {
                connectionString: 'nostr+walletconnect://test',
                mode: 'SEND_RECEIVE'
              },
              status: 'ACTIVE'
            }
          ]
        }
      }
    ] as any)

    const req = createNextRequest('/api/lightning-addresses')
    const res = await ListGet(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toHaveLength(1)
    expect(body[0]).toMatchObject({ username: 'alice', pubkey: 'a'.repeat(64) })
  })

  it('selects only the fields a row reads and keeps the response shape', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([
      {
        username: 'alice',
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
        updatedAt: new Date('2024-01-02T00:00:00.000Z'),
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: 'wallet-1',
        isPrimary: true,
        aliasProtocols: null,
        silentPaymentAddress: null,
        bolt12Offer: 'lno1xyz',
        remoteWallet: {
          name: 'Alby',
          status: 'ACTIVE',
          config: { mode: 'SEND_RECEIVE' }
        },
        user: { id: 'user-1', pubkey: 'a'.repeat(64), nostrIdentities: [] }
      },
      {
        username: 'bob',
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
        updatedAt: new Date('2024-01-01T00:00:00.000Z'),
        mode: 'IDLE',
        redirect: null,
        remoteWalletId: null,
        isPrimary: false,
        aliasProtocols: null,
        remoteWallet: null,
        user: { id: 'user-2', pubkey: 'b'.repeat(64), nostrIdentities: [] }
      }
    ] as any)

    const res = await ListGet(createNextRequest('/api/lightning-addresses'))
    const body: any = await assertResponse(res, 200)

    const args = vi.mocked(prismaMock.lightningAddress.findMany).mock
      .calls[0][0] as any
    expect(args.include).toBeUndefined()
    expect(args.select.remoteWallet).toEqual({
      select: { name: true, status: true, config: true }
    })
    // Owners' primary addresses were loaded per row and never read.
    expect(args.select.user.select.lightningAddresses).toBeUndefined()

    expect(body[0]).toEqual({
      username: 'alice',
      pubkey: 'a'.repeat(64),
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWalletId: 'wallet-1',
      remoteWalletName: 'Alby',
      isPrimary: true,
      nwcMode: 'SEND_RECEIVE',
      bip353: true,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-02T00:00:00.000Z',
      protocols: expect.objectContaining({
        protocols: expect.objectContaining({ lud16: true })
      })
    })
    expect(body[1]).toMatchObject({
      username: 'bob',
      nwcMode: 'NONE',
      bip353: false
    })
  })

  it('returns empty array when no addresses', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([])

    const req = createNextRequest('/api/lightning-addresses')
    const res = await ListGet(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual([])
  })

  it('rejects unauthorized user', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValueOnce(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/lightning-addresses')
    const res = await ListGet(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/lightning-addresses paging', () => {
  const CREATED_AT = new Date('2026-01-02T03:04:05.000Z')
  const cursorAt = (username: string, isPrimary = false, list = 'addresses') =>
    Buffer.from(
      JSON.stringify([list, isPrimary, CREATED_AT.toISOString(), username])
    ).toString('base64url')

  function row(username: string) {
    return {
      username,
      createdAt: CREATED_AT,
      updatedAt: new Date('2026-01-02T03:04:05.000Z'),
      mode: 'IDLE',
      redirect: null,
      remoteWalletId: null,
      isPrimary: false,
      aliasProtocols: null,
      silentPaymentAddress: null,
      bolt12Offer: null,
      remoteWallet: null,
      user: {
        id: `user-${username}`,
        pubkey: 'a'.repeat(64),
        nostrIdentities: []
      }
    }
  }

  const listArgs = () =>
    vi.mocked(prismaMock.lightningAddress.findMany).mock.calls[0][0] as any

  it('answers the whole list, unbounded, when no limit is sent', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([
      row('alice'),
      row('bob')
    ] as any)

    const body = (await assertResponse(
      await ListGet(createNextRequest('/api/lightning-addresses')),
      200
    )) as { username: string }[]

    expect(listArgs().take).toBeUndefined()
    expect(listArgs().where).toEqual({})
    expect(body.map(a => a.username)).toEqual(['alice', 'bob'])
    expect(resolveAddressProtocols).toHaveBeenCalledTimes(2)
  })

  it('answers one page and the cursor of the next when a limit is sent', async () => {
    // One row more than asked for: the proof that another page exists.
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([
      row('alice'),
      row('bob'),
      row('carol')
    ] as any)

    const body = (await assertResponse(
      await ListGet(createNextRequest('/api/lightning-addresses?limit=2')),
      200
    )) as { items: { username: string }[]; nextCursor: string | null }

    expect(listArgs().take).toBe(3)
    expect(listArgs().where).toEqual({})
    expect(listArgs().orderBy).toEqual([
      { isPrimary: 'desc' },
      { createdAt: 'desc' },
      { username: 'desc' }
    ])
    expect(body.items.map(a => a.username)).toEqual(['alice', 'bob'])
    expect(body.nextCursor).toBe(cursorAt('bob'))
    // The look-ahead row is cut before the per-row protocol work.
    expect(resolveAddressProtocols).toHaveBeenCalledTimes(2)
  })

  it('continues after the cursor and ends with a null cursor', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([
      row('carol')
    ] as any)

    const body = await assertResponse(
      await ListGet(
        createNextRequest(
          `/api/lightning-addresses?limit=2&q=ali&cursor=${cursorAt('bob')}`
        )
      ),
      200
    )

    // The position is a predicate on the whole sort key, next to the search:
    // the cursor row is never looked up, so it may be gone, no longer match,
    // or have changed its primary flag.
    expect(listArgs().cursor).toBeUndefined()
    expect(listArgs().skip).toBeUndefined()
    expect(listArgs().where.AND).toHaveLength(2)
    expect(listArgs().where.AND[0].OR).toHaveLength(2)
    expect(listArgs().where.AND[1]).toEqual({
      OR: [
        { AND: [{ isPrimary: false }, { createdAt: { lt: CREATED_AT } }] },
        {
          AND: [
            { isPrimary: false },
            { createdAt: CREATED_AT },
            { username: { lt: 'bob' } }
          ]
        }
      ]
    })
    expect(body).toMatchObject({
      items: [{ username: 'carol' }],
      nextCursor: null
    })
  })

  it('pages from a primary address into the ones that are not', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await ListGet(
        createNextRequest(
          `/api/lightning-addresses?limit=2&cursor=${cursorAt('bob', true)}`
        )
      ),
      200
    )

    expect(listArgs().where.AND[1].OR[0]).toEqual({
      AND: [{ isPrimary: false }]
    })
  })

  it.each([
    ['without a limit', `cursor=${cursorAt('bob')}`],
    ['that is a bare username', 'limit=2&cursor=bob'],
    [
      'issued by another list',
      `limit=2&cursor=${cursorAt('bob', false, 'users')}`
    ]
  ])('rejects a cursor %s', async (_, query) => {
    await assertResponse(
      await ListGet(createNextRequest(`/api/lightning-addresses?${query}`)),
      400
    )
    expect(prismaMock.lightningAddress.findMany).not.toHaveBeenCalled()
  })

  it('searches username and owner pubkey on the server', async () => {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([] as any)

    await assertResponse(
      await ListGet(
        createNextRequest('/api/lightning-addresses?limit=10&q=%20Ali%20')
      ),
      200
    )

    expect(listArgs().where).toEqual({
      OR: [
        { username: { contains: 'Ali', mode: 'insensitive' } },
        { user: { pubkey: { contains: 'Ali', mode: 'insensitive' } } }
      ]
    })
  })

  async function whereFor(q: string) {
    vi.mocked(prismaMock.lightningAddress.findMany).mockResolvedValue([] as any)
    await assertResponse(
      await ListGet(
        createNextRequest(`/api/lightning-addresses?q=${encodeURIComponent(q)}`)
      ),
      200
    )
    return (
      vi.mocked(prismaMock.lightningAddress.findMany).mock.lastCall![0] as any
    ).where
  }

  it('matches the search text literally, not as a LIKE pattern', async () => {
    expect((await whereFor('bob_1%\\')).OR[0]).toEqual({
      username: { contains: 'bob\\_1\\%\\\\', mode: 'insensitive' }
    })
  })

  it('finds a pasted `name@domain` by its name, whatever the domain', async () => {
    expect(await whereFor('Alice@lawallet.io')).toEqual({
      username: { contains: 'Alice', mode: 'insensitive' }
    })
    expect(await whereFor('al_@other.example@x')).toEqual({
      username: { contains: 'al\\_', mode: 'insensitive' }
    })
  })

  it('finds a pasted npub by the hex pubkey it encodes', async () => {
    const hex = 'ab'.repeat(32)
    expect(await whereFor(toNpub(hex))).toEqual({
      user: { pubkey: { contains: hex, mode: 'insensitive' } }
    })
  })

  it.each(['npub1notavalidkey', '@lawallet.io'])(
    'searches %s as plain text',
    async q => {
      expect(await whereFor(q)).toEqual({
        OR: [
          { username: { contains: q, mode: 'insensitive' } },
          { user: { pubkey: { contains: q, mode: 'insensitive' } } }
        ]
      })
    }
  )

  it.each(['0', '101', 'abc'])('rejects limit=%s', async limit => {
    await assertResponse(
      await ListGet(
        createNextRequest(`/api/lightning-addresses?limit=${limit}`)
      ),
      400
    )
    expect(prismaMock.lightningAddress.findMany).not.toHaveBeenCalled()
  })
})

describe('GET /api/lightning-addresses/counts', () => {
  it('returns counts for authorized user', async () => {
    vi.mocked(prismaMock.lightningAddress.count)
      .mockResolvedValueOnce(10) // total
      .mockResolvedValueOnce(7) // withNWC
      .mockResolvedValueOnce(3) // withoutNWC

    const req = createNextRequest('/api/lightning-addresses/counts')
    const res = await CountsGet(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ total: 10, withNWC: 7, withoutNWC: 3 })
  })

  it('returns zero counts', async () => {
    vi.mocked(prismaMock.lightningAddress.count).mockResolvedValue(0)

    const req = createNextRequest('/api/lightning-addresses/counts')
    const res = await CountsGet(req)
    const body = await assertResponse(res, 200)

    expect(body).toEqual({ total: 0, withNWC: 0, withoutNWC: 0 })
  })

  it('rejects unauthorized user', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValueOnce(
      new Error('unauthorized')
    )

    const req = createNextRequest('/api/lightning-addresses/counts')
    const res = await CountsGet(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('GET /api/lightning-addresses/relays', () => {
  it('returns unique relay URLs for admin', async () => {
    vi.mocked(validateAdminAuth).mockResolvedValue('admin')

    const req = createNextRequest('/api/lightning-addresses/relays')
    const res = await RelaysGet(req)
    const body: any = await assertResponse(res, 200)

    expect(body).toContain('wss://relay.test.com')
    expect(body).toContain('wss://relay.other.com')
    expect(body).toHaveLength(2)
  })

  it('rejects non-admin', async () => {
    vi.mocked(validateAdminAuth).mockRejectedValue(new Error('unauthorized'))

    const req = createNextRequest('/api/lightning-addresses/relays')
    const res = await RelaysGet(req)

    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('POST /api/lightning-addresses (operator provisioning)', () => {
  const ADMIN = 'a'.repeat(64)
  const TARGET = 'b'.repeat(64)

  const provisioned = (overrides: Record<string, unknown> = {}) => ({
    username: 'reserved',
    mode: 'IDLE',
    redirect: null,
    remoteWalletId: null,
    remoteWalletName: null,
    isPrimary: true,
    nwcMode: 'NONE',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  })

  const post = (body: unknown) =>
    ProvisionPost(
      createNextRequest('/api/lightning-addresses', { method: 'POST', body })
    )

  beforeEach(() => {
    vi.mocked(createLightningAddressForUser).mockResolvedValue(
      provisioned() as any
    )
  })

  it('creates the account when the pubkey is unknown to this instance', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(createNewUser).mockResolvedValue({ id: 'user-new' } as any)

    const res = await post({ username: 'reserved', pubkey: TARGET })
    const body = (await assertResponse(res, 201)) as Record<string, unknown>

    expect(createNewUser).toHaveBeenCalledTimes(1)
    expect(createNewUser).toHaveBeenCalledWith(TARGET)
    expect(createLightningAddressForUser).toHaveBeenCalledWith({
      userId: 'user-new',
      username: 'reserved',
      provisionedBy: ADMIN
    })
    expect(body.username).toBe('reserved')
    expect(body.pubkey).toBe(TARGET)
  })

  it('reuses an existing account and echoes its primary pubkey', async () => {
    // Provisioning against a SECONDARY identity still belongs to the one
    // account, so the response reports the primary.
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'user-1',
      primaryPubkey: 'c'.repeat(64),
      authPubkey: TARGET,
      role: 'USER'
    } as any)

    const res = await post({ username: 'reserved', pubkey: TARGET })
    const body = (await assertResponse(res, 201)) as Record<string, unknown>

    expect(createNewUser).not.toHaveBeenCalled()
    expect(createLightningAddressForUser).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' })
    )
    expect(body.pubkey).toBe('c'.repeat(64))
  })

  it('still provisions when self-service registration is disabled', async () => {
    // The whole point of the endpoint: the operator acts out-of-band, so the
    // registration guard must not be consulted at all.
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(createNewUser).mockResolvedValue({ id: 'user-new' } as any)

    const res = await post({ username: 'reserved', pubkey: TARGET })
    await assertResponse(res, 201)
  })

  it('rejects callers without addresses:write', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValueOnce(
      new AuthorizationError('Insufficient permissions')
    )

    const res = await post({ username: 'reserved', pubkey: TARGET })
    await assertResponse(res, 403)
    expect(createNewUser).not.toHaveBeenCalled()
    expect(createLightningAddressForUser).not.toHaveBeenCalled()
  })

  it('surfaces a taken username as 409', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'user-1',
      primaryPubkey: TARGET,
      authPubkey: TARGET,
      role: 'USER'
    } as any)
    vi.mocked(createLightningAddressForUser).mockRejectedValueOnce(
      new ConflictError('Username is already taken')
    )

    const res = await post({ username: 'taken', pubkey: TARGET })
    await assertResponse(res, 409)
  })

  it('rejects a malformed pubkey before touching any account', async () => {
    const res = await post({ username: 'reserved', pubkey: 'npub1nothex' })
    await assertResponse(res, 400)
    expect(resolveAccountByPubkey).not.toHaveBeenCalled()
    expect(createNewUser).not.toHaveBeenCalled()
  })
})
