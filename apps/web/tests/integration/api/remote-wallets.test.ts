import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import {
  noOpenPayments,
  prismaMock,
  resetPrismaMock
} from '@/tests/helpers/prisma-mock'
import {
  createRemoteWalletFixture,
  createUserFixture
} from '@/tests/helpers/fixtures'
import { AuthenticationError } from '@/types/server/errors'

// ── Module mocks ───────────────────────────────────────────────────────────
//
// These mirror the patterns used in cards.test.ts. Config + logger are
// mocked because both call `getConfig()` at module load; the maintenance +
// rate-limit middleware are stubbed to no-ops so we only test the route
// logic, not the full middleware chain.

const noteRelayOwnerMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/wallet/relay-guard', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/lib/wallet/relay-guard')>()
  noteRelayOwnerMock.mockImplementation(actual.noteRelayOwner)
  return { ...actual, noteRelayOwner: noteRelayOwnerMock }
})

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1_048_576, maxJsonSize: 1_048_576 },
    nwcVault: {
      secret: 'test-nwc-vault-secret-0123456789abcdef',
      enabled: true
    }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

// The server-side capability probe is a relay round-trip; its own behaviour is
// covered in tests/unit/lib/wallet/nwc-send-capability.test.ts.
vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  resolveNwcModeForCreate: vi.fn(
    async (_conn: string, claimed: string) => claimed
  )
}))

// Removing a wallet reads its live balance first; what a wallet that holds sats
// or stays silent changes is covered in remote-wallet-removal.test.ts.
vi.mock('@/lib/wallet/last-balance', async importOriginal => ({
  ...(await importOriginal<object>()),
  readWalletBalance: vi.fn(async () => 0)
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

// `authHasPermission` keeps its real semantics (the role→permission map) so
// the cross-user tests below are actually decided by RBAC, not by a stub.
vi.mock('@/lib/auth/unified-auth', async () => {
  const { hasPermission } = await import('@/lib/auth/permissions')
  return {
    authenticate: vi.fn(),
    authHasPermission: (
      auth: { role: Parameters<typeof hasPermission>[0]; scopes?: string[] },
      permission: Parameters<typeof hasPermission>[1]
    ) =>
      auth.scopes
        ? auth.scopes.includes(permission)
        : hasPermission(auth.role, permission)
  }
})

import {
  GET as listHandler,
  POST as createHandler
} from '@/app/api/remote-wallets/route'
import {
  GET as getHandler,
  PATCH as patchHandler,
  DELETE as deleteHandler
} from '@/app/api/remote-wallets/[id]/route'
import { GET as forwardingMapHandler } from '@/app/api/remote-wallets/forwarding-map/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveNwcModeForCreate } from '@/lib/wallet/nwc-send-capability'

const USER_PUBKEY = 'a'.repeat(64)
const VALID_NWC = `nostr+walletconnect://${'b'.repeat(64)}?relay=wss%3A%2F%2Fr.example&secret=${'c'.repeat(64)}`

function mockAuth(pubkey = USER_PUBKEY) {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as never,
    method: 'jwt'
  })
}

function mockUnauthenticated() {
  vi.mocked(authenticate).mockRejectedValue(new AuthenticationError('No auth'))
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  noOpenPayments()
})

// ── GET /api/remote-wallets ────────────────────────────────────────────────

describe('GET /api/remote-wallets', () => {
  it("returns the caller's wallets, REVOKED filtered out by default", async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    const active = createRemoteWalletFixture({
      userId: user.id,
      name: 'Active',
      status: 'ACTIVE'
    })
    const disabled = createRemoteWalletFixture({
      userId: user.id,
      name: 'Disabled',
      status: 'DISABLED'
    })
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      active,
      disabled
    ] as never)

    const res = await listHandler(createNextRequest('/api/remote-wallets'))
    const body = (await assertResponse(res, 200)) as Array<{ name: string }>

    expect(body.map(w => w.name)).toEqual(['Active', 'Disabled'])
    expect(prismaMock.remoteWallet.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: user.id, status: { notIn: ['REVOKED', 'DEAD'] } }
      })
    )
  })

  it('returns REVOKED wallets when explicitly requested via ?status=REVOKED', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const revoked = createRemoteWalletFixture({
      userId: user.id,
      name: 'X',
      status: 'REVOKED'
    })
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      revoked
    ] as never)

    const res = await listHandler(
      createNextRequest('/api/remote-wallets', {
        searchParams: { status: 'REVOKED' }
      })
    )
    const body = (await assertResponse(res, 200)) as Array<{
      name: string
      status: string
    }>

    expect(body).toHaveLength(1)
    expect(body[0].status).toBe('REVOKED')
  })

  it('filters out DEAD (archived) wallets by default', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    const active = createRemoteWalletFixture({
      userId: user.id,
      name: 'Active',
      status: 'ACTIVE'
    })
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      active
    ] as never)

    const res = await listHandler(createNextRequest('/api/remote-wallets'))
    const body = (await assertResponse(res, 200)) as Array<{ name: string }>

    expect(body.map(w => w.name)).toEqual(['Active'])
    const where = vi.mocked(prismaMock.remoteWallet.findMany).mock.calls[0][0]
      ?.where as { status: { notIn: string[] } }
    expect(where.status.notIn).toContain('DEAD')
  })

  it('returns DEAD wallets (with diedAt) via ?status=DEAD', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const dead = createRemoteWalletFixture({
      userId: user.id,
      name: 'Ghost',
      status: 'DEAD',
      diedAt: new Date('2026-06-01T00:00:00Z')
    })
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      dead
    ] as never)

    const res = await listHandler(
      createNextRequest('/api/remote-wallets', {
        searchParams: { status: 'DEAD' }
      })
    )
    const body = (await assertResponse(res, 200)) as Array<{
      status: string
      diedAt: string | null
    }>

    expect(body).toHaveLength(1)
    expect(body[0].status).toBe('DEAD')
    expect(body[0].diedAt).toBe('2026-06-01T00:00:00.000Z')
  })

  it('passes type filter through to the Prisma query', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([] as never)

    await listHandler(
      createNextRequest('/api/remote-wallets', {
        searchParams: { type: 'NWC' }
      })
    )

    expect(prismaMock.remoteWallet.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: user.id, type: 'NWC' })
      })
    )
  })

  it('orders default-first then createdAt desc', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([] as never)

    await listHandler(createNextRequest('/api/remote-wallets'))

    expect(prismaMock.remoteWallet.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
      })
    )
  })

  it('returns custody on every wallet, lowercased', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
      createRemoteWalletFixture({ userId: user.id, name: 'Old' }),
      createRemoteWalletFixture({
        userId: user.id,
        name: 'Vaulted',
        custody: 'BACKEND'
      })
    ] as never)

    const res = await listHandler(createNextRequest('/api/remote-wallets'))
    const body = (await assertResponse(res, 200)) as Array<{
      name: string
      custody: string
    }>

    expect(body.map(w => [w.name, w.custody])).toEqual([
      ['Old', 'both'],
      ['Vaulted', 'backend']
    ])
  })

  it('does NOT leak the config field in the response', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const w = createRemoteWalletFixture({
      userId: user.id,
      config: { connectionString: VALID_NWC, mode: 'RECEIVE' }
    })
    vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([w] as never)

    const res = await listHandler(createNextRequest('/api/remote-wallets'))
    const body = (await assertResponse(res, 200)) as Array<
      Record<string, unknown>
    >

    expect(body[0]).not.toHaveProperty('config')
    expect(body[0]).not.toHaveProperty('userId')
  })

  it('returns 401 when unauthenticated', async () => {
    mockUnauthenticated()
    const res = await listHandler(createNextRequest('/api/remote-wallets'))
    expect(res.status).toBe(401)
  })
})

describe('GET /api/remote-wallets/forwarding-map', () => {
  it('returns only the caller-owned forwarding projection', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWalletReceiveAction.findMany).mockResolvedValue([
      {
        remoteWalletId: 'wallet-1',
        enabled: true,
        currentRevision: {
          destinations: [
            { address: 'alice@example.com', allocationBps: 10_000 }
          ]
        }
      }
    ] as never)

    const response = await forwardingMapHandler(
      createNextRequest('/api/remote-wallets/forwarding-map')
    )
    const body = (await assertResponse(response, 200)) as {
      actions: unknown[]
    }

    expect(body.actions).toEqual([
      {
        walletId: 'wallet-1',
        enabled: true,
        destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
      }
    ])
    expect(prismaMock.remoteWalletReceiveAction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          remoteWallet: {
            userId: user.id,
            status: { notIn: ['REVOKED', 'DEAD'] }
          },
          currentRevisionId: { not: null }
        }
      })
    )
  })

  it('does not return a REVOKED wallet receive action', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    type MapRow = {
      remoteWalletId: string
      enabled: boolean
      status: 'ACTIVE' | 'REVOKED' | 'DEAD'
      currentRevision: {
        destinations: Array<{ address: string; allocationBps: number }>
      }
    }

    const rows: MapRow[] = [
      {
        remoteWalletId: 'active-wallet',
        enabled: true,
        status: 'ACTIVE',
        currentRevision: {
          destinations: [
            { address: 'alice@example.com', allocationBps: 10_000 }
          ]
        }
      },
      {
        remoteWalletId: 'revoked-wallet',
        enabled: false,
        status: 'REVOKED',
        currentRevision: {
          destinations: [{ address: 'bob@example.com', allocationBps: 10_000 }]
        }
      }
    ]

    vi.mocked(prismaMock.remoteWalletReceiveAction.findMany).mockImplementation(
      (async (args: {
        where?: { remoteWallet?: { status?: { notIn?: string[] } } }
      }) => {
        const notIn = args?.where?.remoteWallet?.status?.notIn
        return rows
          .filter(row => !notIn?.includes(row.status))
          .map(row => ({
            remoteWalletId: row.remoteWalletId,
            enabled: row.enabled,
            currentRevision: row.currentRevision
          }))
      }) as any
    )

    const response = await forwardingMapHandler(
      createNextRequest('/api/remote-wallets/forwarding-map')
    )
    const body = (await assertResponse(response, 200)) as {
      actions: Array<{ walletId: string }>
    }

    expect(body.actions).toEqual([
      {
        walletId: 'active-wallet',
        enabled: true,
        destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
      }
    ])
    expect(body.actions).not.toContainEqual(
      expect.objectContaining({ walletId: 'revoked-wallet' })
    )
  })
})

// ── POST /api/remote-wallets ───────────────────────────────────────────────

describe('POST /api/remote-wallets', () => {
  it('creates a wallet with valid NWC config', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const created = createRemoteWalletFixture({
      userId: user.id,
      name: 'My Wallet'
    })
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      created as never
    )

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'My Wallet',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    const body = (await assertResponse(res, 201)) as {
      name: string
      type: string
    }

    expect(body.name).toBe('My Wallet')
    expect(body.type).toBe('NWC')
    expect(noteRelayOwnerMock).toHaveBeenCalledWith(VALID_NWC, {
      userId: user.id
    })
  })

  it.each([
    ['a relay on a private network', ['ws://10.0.0.5'], 'private network'],
    [
      'more than five relays',
      Array.from({ length: 6 }, (_, i) => `wss://r${i}.example`),
      'at most 5 relays'
    ]
  ])(
    'answers 400 for %s and saves nothing',
    async (_label, relays, message) => {
      vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
      mockAuth()
      vi.mocked(prismaMock.user.findUnique).mockResolvedValue(
        createUserFixture({ pubkey: USER_PUBKEY }) as never
      )

      const res = await createHandler(
        createNextRequest('/api/remote-wallets', {
          method: 'POST',
          body: {
            name: 'Inside',
            type: 'NWC',
            config: {
              connectionString: `nostr+walletconnect://${'b'.repeat(64)}?${relays
                .map(relay => `relay=${encodeURIComponent(relay)}`)
                .join('&')}&secret=${'c'.repeat(64)}`
            }
          }
        })
      )
      vi.unstubAllEnvs()

      const body = await assertResponse(res, 400)
      expect(JSON.stringify(body)).toContain(message)
      expect(JSON.stringify(body)).not.toContain('10.0.0.5')
      expect(prismaMock.remoteWallet.create).not.toHaveBeenCalled()
    }
  )

  it('creates with custody both by default and backend when asked', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.create).mockImplementation((async ({
      data
    }: {
      data: Record<string, unknown>
    }) => createRemoteWalletFixture({ ...data })) as never)

    const plain = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'A',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(
      ((await assertResponse(plain, 201)) as { custody: string }).custody
    ).toBe('both')

    const backend = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'B',
          type: 'NWC',
          custody: 'backend',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(
      ((await assertResponse(backend, 201)) as { custody: string }).custody
    ).toBe('backend')
    expect(prismaMock.remoteWallet.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ custody: 'BACKEND' })
      })
    )
  })

  it('rejects custody local — the instance never stores a local wallet', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'L',
          type: 'NWC',
          custody: 'local',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(res.status).toBe(400)
    expect(prismaMock.remoteWallet.create).not.toHaveBeenCalled()
  })

  it('persists the mode the server-side capability probe resolved', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      createRemoteWalletFixture({ userId: user.id }) as never
    )

    await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'X',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )

    expect(prismaMock.remoteWallet.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          config: expect.objectContaining({
            connectionString: expect.stringMatching(/^lwrw1:/),
            mode: 'RECEIVE'
          }),
          nwcConfigEncryptedAt: expect.any(Date)
        })
      })
    )
  })

  it('stores SEND_RECEIVE when the wallet grants sending, whatever the client claimed', async () => {
    // Regression: the client's probe is a debounced browser round-trip that
    // falls back to RECEIVE when it doesn't finish, which used to pin a capable
    // wallet receive-only with no way to repair it.
    vi.mocked(resolveNwcModeForCreate).mockResolvedValueOnce('SEND_RECEIVE')
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      createRemoteWalletFixture({ userId: user.id }) as never
    )

    await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'X',
          type: 'NWC',
          config: { connectionString: VALID_NWC, mode: 'RECEIVE' }
        }
      })
    )

    expect(prismaMock.remoteWallet.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          config: expect.objectContaining({ mode: 'SEND_RECEIVE' })
        })
      })
    )
  })

  it('rejects a config that fails the driver schema', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'X',
          type: 'NWC',
          config: { connectionString: 'https://not-nwc' }
        }
      })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.remoteWallet.create).not.toHaveBeenCalled()
  })

  it('rejects an empty name', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: '   ',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(res.status).toBe(400)
  })

  it('returns 409 when the (userId, name) unique index fires', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const conflict = Object.assign(new Error('unique violation'), {
      code: 'P2002'
    })
    vi.mocked(prismaMock.remoteWallet.create).mockRejectedValue(conflict)

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'Duplicate',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(res.status).toBe(409)
  })

  it('rethrows non-P2002 DB errors as a 500', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    // A generic DB failure (no P2002 code) must not be swallowed as a 409.
    vi.mocked(prismaMock.remoteWallet.create).mockRejectedValue(
      new Error('connection reset')
    )

    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'X',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(res.status).toBe(500)
  })

  it('binds the primary address when creating a new wallet with isDefault=true', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const created = createRemoteWalletFixture({
      id: 'new-primary',
      userId: user.id,
      isDefault: false
    })
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      created as never
    )
    vi.mocked(prismaMock.lightningAddress.findFirst)
      .mockResolvedValueOnce({ username: 'alice' } as never)
      .mockResolvedValueOnce({
        mode: 'CUSTOM_NWC',
        remoteWalletId: created.id
      } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'Default',
          type: 'NWC',
          config: { connectionString: VALID_NWC },
          isDefault: true
        }
      })
    )

    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith({
      where: { username: 'alice' },
      data: {
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: created.id
      }
    })
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id, isDefault: true, id: { not: created.id } },
      data: { isDefault: false }
    })
  })

  it('does NOT make the first wallet primary automatically', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      createRemoteWalletFixture({ userId: user.id, isDefault: false }) as never
    )

    await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        // Note: isDefault NOT requested.
        body: {
          name: 'First',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )

    expect(prismaMock.remoteWallet.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isDefault: false })
      })
    )
  })

  it('does NOT make a subsequent wallet primary by default', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.create).mockResolvedValue(
      createRemoteWalletFixture({ userId: user.id, isDefault: false }) as never
    )

    await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'Second',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )

    expect(prismaMock.remoteWallet.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isDefault: false })
      })
    )
  })

  it('returns 401 when unauthenticated', async () => {
    mockUnauthenticated()
    const res = await createHandler(
      createNextRequest('/api/remote-wallets', {
        method: 'POST',
        body: {
          name: 'X',
          type: 'NWC',
          config: { connectionString: VALID_NWC }
        }
      })
    )
    expect(res.status).toBe(401)
  })
})

// ── GET /api/remote-wallets/[id] ───────────────────────────────────────────

describe('GET /api/remote-wallets/[id]', () => {
  it('returns the wallet when owned by the caller', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      name: 'Mine'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await getHandler(
      createNextRequest('/api/remote-wallets/w1'),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { name: string }
    expect(body.name).toBe('Mine')
  })

  it('lets an admin read another user\u2019s wallet, flagged read-only', async () => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: USER_PUBKEY,
      role: 'ADMIN' as never,
      method: 'jwt'
    })
    const caller = createUserFixture({ pubkey: USER_PUBKEY })
    const owner = createUserFixture({ pubkey: 'd'.repeat(64) })
    vi.mocked(prismaMock.user.findUnique)
      .mockResolvedValueOnce(caller as never)
      .mockResolvedValueOnce({ pubkey: owner.pubkey } as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: owner.id,
      name: 'Theirs'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await getHandler(
      createNextRequest('/api/remote-wallets/w1'),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as {
      name: string
      isOwner: boolean
      ownerPubkey: string
      config?: unknown
    }

    expect(body.name).toBe('Theirs')
    // The UI switches to view-only on this flag.
    expect(body.isOwner).toBe(false)
    expect(body.ownerPubkey).toBe(owner.pubkey)
    // The encrypted NWC blob must never ride along on the cross-user read.
    expect(body.config).toBeUndefined()
  })

  it('returns 404 (not 403) when the wallet belongs to another user', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: 'other-user' })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await getHandler(
      createNextRequest('/api/remote-wallets/w1'),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(404)
  })

  it('returns 404 when the wallet does not exist', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      null as never
    )

    const res = await getHandler(
      createNextRequest('/api/remote-wallets/missing'),
      createParamsPromise({ id: 'missing' })
    )
    expect(res.status).toBe(404)
  })
})

// ── PATCH /api/remote-wallets/[id] ─────────────────────────────────────────

describe('PATCH /api/remote-wallets/[id]', () => {
  it('renames the wallet', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      name: 'Renamed'
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'Renamed' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { name: string }
    expect(body.name).toBe('Renamed')
  })

  it('isDefault=true binds the primary address to the wallet', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue(wallet as never)
    vi.mocked(prismaMock.remoteWallet.findUniqueOrThrow).mockResolvedValue({
      ...wallet,
      isDefault: true
    } as never)
    vi.mocked(prismaMock.lightningAddress.findFirst)
      .mockResolvedValueOnce({ username: 'alice' } as never)
      .mockResolvedValueOnce({ username: 'alice' } as never)
      .mockResolvedValueOnce({
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'w1'
      } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)

    await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { isDefault: true }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith({
      where: { username: 'alice' },
      data: {
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: 'w1'
      }
    })
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id, isDefault: true, id: { not: 'w1' } },
      data: { isDefault: false }
    })
  })

  // Restoring an auto-archived wallet has to clear the death record: the
  // archived-wallets UI keys off `diedAt`, and a stale `diedReason` would keep
  // describing a wallet that works again. The listener's own idle clock is reset
  // by the `remote_wallet_changed` reconcile that this write triggers.
  it('clears diedAt/diedReason when an archived wallet is restored', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'DEAD',
      diedAt: new Date('2026-09-01T00:00:00Z'),
      diedReason: 'warmup_failed'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'ACTIVE',
      diedAt: null,
      diedReason: null
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { status: 'ACTIVE' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as {
      status: string
      diedAt: string | null
      diedReason: string | null
    }
    expect(body).toMatchObject({
      status: 'ACTIVE',
      diedAt: null,
      diedReason: null
    })
    expect(prismaMock.remoteWallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: expect.objectContaining({
        status: 'ACTIVE',
        diedAt: null,
        diedReason: null
      })
    })
  })

  it('leaves the death record alone when the status is not restored', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'DEAD',
      diedAt: new Date('2026-09-01T00:00:00Z'),
      diedReason: 'idle'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue(wallet as never)

    await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'Renamed while archived' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const data = vi.mocked(prismaMock.remoteWallet.update).mock.calls[0][0]
      .data as Record<string, unknown>
    expect(data).not.toHaveProperty('diedAt')
    expect(data).not.toHaveProperty('diedReason')
  })

  it('changes status to DISABLED', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'DISABLED'
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { status: 'DISABLED' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { status: string }
    expect(body.status).toBe('DISABLED')
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).toHaveBeenCalledTimes(1)
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).toHaveBeenCalledWith({
      where: { remoteWalletId: 'w1' },
      data: { enabled: false, pausedAt: expect.any(Date) }
    })
  })

  it('pauses forwarding even when isDefault=true is set in the same request as a non-ACTIVE status', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'DISABLED'
    } as never)
    vi.mocked(prismaMock.remoteWallet.findUniqueOrThrow).mockResolvedValue({
      ...wallet,
      status: 'DISABLED',
      isDefault: true
    } as never)
    vi.mocked(prismaMock.lightningAddress.findFirst)
      .mockResolvedValueOnce({ username: 'alice' } as never)
      .mockResolvedValueOnce({ username: 'alice' } as never)
      .mockResolvedValueOnce({
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'w1'
      } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)
    vi.mocked(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).mockResolvedValue({
      count: 1
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { isDefault: true, status: 'DISABLED' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as {
      status: string
      isDefault: boolean
    }
    expect(body.status).toBe('DISABLED')
    expect(body.isDefault).toBe(true)
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).toHaveBeenCalledTimes(1)
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).toHaveBeenCalledWith({
      where: { remoteWalletId: 'w1' },
      data: { enabled: false, pausedAt: expect.any(Date) }
    })
    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith({
      where: { username: 'alice' },
      data: {
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWalletId: 'w1'
      }
    })
  })

  it('pauses forwarding and clears the primary link when status changes to REVOKED', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      isDefault: true
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'REVOKED'
    } as never)
    vi.mocked(prismaMock.remoteWallet.findUniqueOrThrow).mockResolvedValue({
      ...wallet,
      status: 'REVOKED',
      isDefault: false
    } as never)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      mode: 'IDLE',
      remoteWalletId: null
    } as never)
    vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue({
      count: 1
    } as never)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 1
    } as never)
    vi.mocked(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).mockResolvedValue({
      count: 1
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { status: 'REVOKED' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as {
      status: string
      isDefault: boolean
    }
    expect(body.status).toBe('REVOKED')
    expect(body.isDefault).toBe(false)
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).toHaveBeenCalledWith({
      where: { remoteWalletId: 'w1' },
      data: { enabled: false, pausedAt: expect.any(Date) }
    })
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id, isPrimary: true, remoteWalletId: 'w1' },
      data: { mode: 'IDLE', redirect: null, remoteWalletId: null }
    })
  })

  it('does not pause forwarding when re-activating to ACTIVE', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'DISABLED'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'ACTIVE'
    } as never)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { status: 'ACTIVE' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { status: string }
    expect(body.status).toBe('ACTIVE')
    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).not.toHaveBeenCalled()
  })

  it('does not pause forwarding when only renaming (no status field)', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      name: 'Renamed'
    } as never)

    await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'Renamed' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(
      prismaMock.remoteWalletReceiveAction.updateMany
    ).not.toHaveBeenCalled()
  })

  it('rejects an empty body', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: {}
      }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(400)
  })

  it('returns 404 when the wallet belongs to another user', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: 'other-user' })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'Hijack' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.remoteWallet.update).not.toHaveBeenCalled()
  })

  describe('choosing the wallet of the primary address', () => {
    async function patch(
      body: object,
      wallet: Parameters<typeof createRemoteWalletFixture>[0] = {}
    ) {
      mockAuth()
      const user = createUserFixture({ pubkey: USER_PUBKEY })
      vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
      vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
        createRemoteWalletFixture({
          id: 'w1',
          userId: user.id,
          ...wallet
        }) as never
      )
      const res = await patchHandler(
        createNextRequest('/api/remote-wallets/w1', { method: 'PATCH', body }),
        createParamsPromise({ id: 'w1' })
      )
      return { status: res.status, body: JSON.stringify(await res.json()) }
    }

    it.each([
      [
        'to take the flag away',
        { isDefault: false },
        {},
        /derived from the primary/
      ],
      [
        'an archived wallet',
        { isDefault: true },
        { status: 'DEAD' as const },
        /archived wallet/
      ],
      [
        'a wallet that the same request archives',
        { isDefault: true, status: 'REVOKED' },
        {},
        /archived wallet/
      ],
      [
        'a wallet while there is no primary address',
        { isDefault: true },
        {},
        /Set a primary lightning address first/
      ]
    ])('refuses %s', async (_, body, wallet, message) => {
      const res = await patch(body, wallet)

      expect(res.status).toBe(400)
      expect(res.body).toMatch(message)
      expect(prismaMock.remoteWallet.update).not.toHaveBeenCalled()
      expect(prismaMock.lightningAddress.update).not.toHaveBeenCalled()
    })
  })

  it('returns 409 on a name collision', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    const conflict = Object.assign(new Error('unique violation'), {
      code: 'P2002'
    })
    vi.mocked(prismaMock.remoteWallet.update).mockRejectedValue(conflict)

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'Taken' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(409)
  })

  it('rethrows non-P2002 DB errors as a 500', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockRejectedValue(
      new Error('connection reset')
    )

    const res = await patchHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { name: 'New' }
      }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(500)
  })
})

// ── DELETE /api/remote-wallets/[id] ────────────────────────────────────────

describe('DELETE /api/remote-wallets/[id]', () => {
  it('soft-deletes by setting status to REVOKED and clearing isDefault', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      isDefault: true
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue({
      ...wallet,
      status: 'REVOKED',
      isDefault: false
    } as never)

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', { method: 'DELETE' }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(204)
    expect(prismaMock.remoteWallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: { status: 'REVOKED', isDefault: false }
    })
  })

  it('?permanent=true hard-deletes an archived (DEAD) wallet', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'DEAD'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.delete).mockResolvedValue(wallet as never)

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'DELETE',
        searchParams: { permanent: 'true' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(res.status).toBe(204)
    expect(prismaMock.remoteWallet.delete).toHaveBeenCalledWith({
      where: { id: 'w1' }
    })
    // A hard delete must NOT also run the soft-delete update.
    expect(prismaMock.remoteWallet.update).not.toHaveBeenCalled()
  })

  it('?permanent=true refuses a wallet with a withdraw link being paid (409)', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'DEAD'
      }) as never
    )
    // Only this wallet can say what became of the claim.
    vi.mocked(prismaMock.withdrawLink.findFirst).mockResolvedValue({
      id: 'link-1'
    } as never)

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'DELETE',
        searchParams: { permanent: 'true' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(res.status).toBe(409)
    expect(prismaMock.withdrawLink.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ walletId: 'w1', status: 'PENDING' }),
      select: { id: true }
    })
    expect(prismaMock.remoteWallet.delete).not.toHaveBeenCalled()
  })

  it('?permanent=true refuses to hard-delete an ACTIVE wallet (400)', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'ACTIVE'
    })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'DELETE',
        searchParams: { permanent: 'true' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.remoteWallet.delete).not.toHaveBeenCalled()
  })

  it('?permanent=true keeps a wallet whose forwards are on record', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'DEAD'
      }) as never
    )
    vi.mocked(
      prismaMock.remoteWalletForwardReceipt.findFirst
    ).mockResolvedValue({ id: 'receipt-1' } as never)

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'DELETE',
        searchParams: { permanent: 'true' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(res.status).toBe(409)
    expect(prismaMock.remoteWallet.delete).not.toHaveBeenCalled()
  })

  it('returns 404 when the wallet belongs to another user', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: 'other-user' })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )

    const res = await deleteHandler(
      createNextRequest('/api/remote-wallets/w1', { method: 'DELETE' }),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(404)
    expect(prismaMock.remoteWallet.update).not.toHaveBeenCalled()
  })
})
