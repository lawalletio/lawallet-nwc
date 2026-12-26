import { Resolver } from 'node:dns/promises'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createRemoteWalletFixture,
  createUserFixture
} from '@/tests/helpers/fixtures'
import { AuthenticationError } from '@/types/server/errors'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    nwcVault: {
      secret: 'test-balance-nwc-vault-secret-0123456789abcdef',
      enabled: true
    }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))

vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))

// The balance route reads through the driver → NWC driver →
// getServerNwcClient → @getalby/sdk NWCClient.getBalance. Mock it so we
// never hit a relay; getBalance returns msats.
const getBalanceMock = vi.fn()
vi.mock('@getalby/sdk', () => {
  class FakeNWCClient {
    getBalance = getBalanceMock
    close = vi.fn()
  }
  return { NWCClient: FakeNWCClient }
})

import { GET as balanceHandler } from '@/app/api/remote-wallets/[id]/balance/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { closeAllServerNwcClients } from '@/lib/wallet/drivers/nwc-client-cache'
import { encryptRemoteWalletEnvelope } from '@/lib/wallet/remote-wallet-vault-core'

const USER_PUBKEY = 'a'.repeat(64)

function mockAuth(pubkey = USER_PUBKEY) {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey,
    role: 'USER' as never,
    method: 'jwt'
  })
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  closeAllServerNwcClients()
})

describe('GET /api/remote-wallets/[id]/balance', () => {
  it('returns the balance (sats) for an owned ACTIVE wallet', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    const wallet = createRemoteWalletFixture({
      id: 'w1',
      userId: user.id,
      status: 'ACTIVE'
    })
    const connectionString = (wallet.config as { connectionString: string })
      .connectionString
    wallet.config = {
      ...wallet.config,
      connectionString: encryptRemoteWalletEnvelope(
        connectionString,
        'w1',
        'test-balance-nwc-vault-secret-0123456789abcdef'
      )
    }
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    getBalanceMock.mockResolvedValueOnce({ balance: 12_345_000 }) // msats

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { balanceSats: number }
    expect(body.balanceSats).toBe(12_345)
  })

  it('returns 404 when the wallet belongs to another user', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({ id: 'w1', userId: 'someone-else' }) as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(404)
    expect(getBalanceMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a REVOKED wallet (no live balance)', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'REVOKED'
      }) as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(404)
    expect(getBalanceMock).not.toHaveBeenCalled()
  })

  it('dials a DEAD wallet so a restore can see what it still holds', async () => {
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
    getBalanceMock.mockResolvedValue({ balance: 177_676_000 })

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    const body = await assertResponse(res, 200)
    expect(body).toEqual({ balanceSats: 177_676, reachable: true })
    // Remembered as the last balance — the archive guard reads it.
    expect(prismaMock.$executeRaw).toHaveBeenCalled()
  })

  it('reports an unreachable wallet as 0 and not reachable', async () => {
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
    getBalanceMock.mockRejectedValue(new Error('relay down'))

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    const body = await assertResponse(res, 200)
    expect(body).toEqual({ balanceSats: 0, reachable: false })
  })

  it('returns 404 when the wallet does not exist', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      null as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/missing/balance'),
      createParamsPromise({ id: 'missing' })
    )
    expect(res.status).toBe(404)
  })

  it('returns 0 when the driver fails to read the balance', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'ACTIVE'
      }) as never
    )
    getBalanceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { balanceSats: number }
    expect(body.balanceSats).toBe(0)
  })

  it('says so when this server refuses the relays', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'ACTIVE',
        config: {
          connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=ws%3A%2F%2F10.0.0.5&secret=${'b'.repeat(64)}`,
          mode: 'RECEIVE'
        }
      }) as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    vi.unstubAllEnvs()

    expect(await assertResponse(res, 200)).toEqual({
      balanceSats: 0,
      reachable: false,
      reason: 'relay_refused'
    })
    expect(getBalanceMock).not.toHaveBeenCalled()
  })

  it('says so when no relay name of the wallet has an address', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    vi.spyOn(Resolver.prototype, 'resolve4').mockRejectedValue(new Error('x'))
    vi.spyOn(Resolver.prototype, 'resolve6').mockRejectedValue(new Error('x'))
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'ACTIVE',
        config: {
          connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Fgone.example&secret=${'b'.repeat(64)}`,
          mode: 'RECEIVE'
        }
      }) as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    vi.unstubAllEnvs()
    vi.restoreAllMocks()

    expect(await assertResponse(res, 200)).toEqual({
      balanceSats: 0,
      reachable: false,
      reason: 'relay_unresolved'
    })
  })

  it('returns 0 when the stored vault envelope cannot be decrypted', async () => {
    mockAuth()
    const user = createUserFixture({ pubkey: USER_PUBKEY })
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({
        id: 'w1',
        userId: user.id,
        status: 'ACTIVE',
        config: {
          connectionString: 'lwrw1:not-a-valid-envelope',
          mode: 'RECEIVE'
        }
      }) as never
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    const body = (await assertResponse(res, 200)) as { balanceSats: number }
    expect(body.balanceSats).toBe(0)
    expect(getBalanceMock).not.toHaveBeenCalled()
  })

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('No auth')
    )

    const res = await balanceHandler(
      createNextRequest('/api/remote-wallets/w1/balance'),
      createParamsPromise({ id: 'w1' })
    )
    expect(res.status).toBe(401)
  })
})
