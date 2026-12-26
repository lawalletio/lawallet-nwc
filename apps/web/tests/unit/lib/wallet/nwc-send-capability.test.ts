import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/config', () => ({
  getConfig: () => ({ logLevel: 'silent' })
}))

const getInfo = vi.fn()
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({
  getServerNwcClient: vi.fn(async () => ({ getInfo }))
}))

vi.mock('@/lib/prisma', () => ({
  prisma: { $executeRaw: vi.fn() }
}))

import { prisma } from '@/lib/prisma'
import {
  nwcWalletCanSend,
  probeNwcCanSend,
  resolveNwcModeForCreate
} from '@/lib/wallet/nwc-send-capability'

const CONNECTION = 'nostr+walletconnect://abc'
const SENDABLE = { methods: ['get_info', 'make_invoice', 'pay_invoice'] }
const RECEIVE_ONLY = { methods: ['get_info', 'make_invoice'] }

beforeEach(() => {
  getInfo.mockReset()
  vi.mocked(prisma.$executeRaw).mockReset()
  vi.mocked(prisma.$executeRaw).mockResolvedValue(1)
})

describe('probeNwcCanSend', () => {
  it('returns null when the wallet cannot be reached', async () => {
    getInfo.mockRejectedValue(new Error('relay down'))
    expect(await probeNwcCanSend(CONNECTION)).toBeNull()
  })

  it('gives up on a wallet that does not answer within three seconds', async () => {
    vi.useFakeTimers()
    try {
      getInfo.mockReturnValue(new Promise(() => {}))
      let verdict: boolean | null | undefined
      void probeNwcCanSend(CONNECTION).then(result => {
        verdict = result
      })

      await vi.advanceTimersByTimeAsync(2_999)
      expect(verdict).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(verdict).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports whether pay_invoice is granted', async () => {
    getInfo.mockResolvedValue(SENDABLE)
    expect(await probeNwcCanSend(CONNECTION)).toBe(true)

    getInfo.mockResolvedValue(RECEIVE_ONLY)
    expect(await probeNwcCanSend(CONNECTION)).toBe(false)
  })
})

describe('nwcWalletCanSend', () => {
  it('trusts a stored SEND_RECEIVE without touching the relay', async () => {
    const canSend = await nwcWalletCanSend({
      userId: 'user-1',
      walletId: 'w1',
      config: { connectionString: CONNECTION, mode: 'SEND_RECEIVE' }
    })

    expect(canSend).toBe(true)
    expect(getInfo).not.toHaveBeenCalled()
  })

  it('repairs a stale RECEIVE when the wallet does grant pay_invoice', async () => {
    getInfo.mockResolvedValue(SENDABLE)

    const canSend = await nwcWalletCanSend({
      userId: 'user-1',
      walletId: 'stale-wallet',
      config: { connectionString: CONNECTION, mode: 'RECEIVE' }
    })

    expect(canSend).toBe(true)
    // One statement that names only the `mode` key: the connection string is
    // never read back and rewritten, so a rotation in between survives. What
    // the statement does to a row is covered in the Postgres tier.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1)
    const [sql, ...params] = vi.mocked(prisma.$executeRaw).mock.calls[0]
    expect((sql as unknown as string[]).join('?')).toContain(
      `jsonb_set("config", '{mode}', '"SEND_RECEIVE"')`
    )
    expect(params).toEqual(['stale-wallet'])
  })

  it('still lets the payment through when the repair cannot be saved', async () => {
    getInfo.mockResolvedValue(SENDABLE)
    vi.mocked(prisma.$executeRaw).mockRejectedValue(new Error('db down'))

    expect(
      await nwcWalletCanSend({
        userId: 'user-1',
        walletId: 'stale-wallet',
        config: { connectionString: CONNECTION, mode: 'RECEIVE' }
      })
    ).toBe(true)
  })

  it('still refuses a genuinely receive-only wallet, and caches that', async () => {
    getInfo.mockResolvedValue(RECEIVE_ONLY)

    const first = await nwcWalletCanSend({
      userId: 'user-1',
      walletId: 'receive-only',
      config: { connectionString: CONNECTION, mode: 'RECEIVE' }
    })
    const second = await nwcWalletCanSend({
      userId: 'user-1',
      walletId: 'receive-only',
      config: { connectionString: CONNECTION, mode: 'RECEIVE' }
    })

    expect(first).toBe(false)
    expect(second).toBe(false)
    expect(prisma.$executeRaw).not.toHaveBeenCalled()
    // Second call served from the negative cache — no extra relay round-trip.
    expect(getInfo).toHaveBeenCalledTimes(1)
  })

  it('refuses when the wallet is unreachable rather than assuming it can pay', async () => {
    getInfo.mockRejectedValue(new Error('relay down'))

    const canSend = await nwcWalletCanSend({
      userId: 'user-1',
      walletId: 'unreachable',
      config: { connectionString: CONNECTION, mode: 'RECEIVE' }
    })

    expect(canSend).toBe(false)
    expect(prisma.$executeRaw).not.toHaveBeenCalled()
  })
})

describe('resolveNwcModeForCreate', () => {
  it('upgrades a client-claimed RECEIVE the wallet contradicts', async () => {
    getInfo.mockResolvedValue(SENDABLE)
    expect(await resolveNwcModeForCreate(CONNECTION, 'RECEIVE')).toBe(
      'SEND_RECEIVE'
    )
  })

  it('downgrades a client-claimed SEND_RECEIVE the wallet does not grant', async () => {
    getInfo.mockResolvedValue(RECEIVE_ONLY)
    expect(await resolveNwcModeForCreate(CONNECTION, 'SEND_RECEIVE')).toBe(
      'RECEIVE'
    )
  })

  it('keeps the claimed mode when the wallet is unreachable', async () => {
    getInfo.mockRejectedValue(new Error('relay down'))
    expect(await resolveNwcModeForCreate(CONNECTION, 'SEND_RECEIVE')).toBe(
      'SEND_RECEIVE'
    )
  })
})
