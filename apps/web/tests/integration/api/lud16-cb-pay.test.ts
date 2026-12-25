import { beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import b11 from 'bolt11'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from 'nostr-tools/pure'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { signedInvoice } from '@/tests/helpers/bolt11'

/**
 * LUD-16 callback paths `lud16.test.ts` does not reach: NIP-57 zap invoices,
 * a wallet that answers without a usable invoice, and on-demand LNCurl
 * provisioning. The wallet is a fake driver that returns real signed bolt11,
 * so the callback's own decode-and-compare runs for real.
 */

const mocks = vi.hoisted(() => ({
  driverForWallet: vi.fn(),
  mint: vi.fn(),
  getSettings: vi.fn(),
  zapCapability: vi.fn(),
  createLncurlRemoteWallet: vi.fn(),
  reviveDeadCourtesyWallet: vi.fn(),
  syncPrimaryRemoteWalletFlag: vi.fn(),
  getPrimaryRemoteWalletForUser: vi.fn(),
  readWalletBalance: vi.fn(),
  holdsProtectedBalance: vi.fn(),
  emit: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { lud16Callback: {} }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))

vi.mock('@/lib/settings', () => ({ getSettings: mocks.getSettings }))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: mocks.emit }
}))

vi.mock('@/lib/wallet/drivers', async importActual => ({
  ...(await importActual<typeof import('@/lib/wallet/drivers')>()),
  driverForWallet: mocks.driverForWallet
}))

vi.mock('@/lib/nostr/zap-receipts', () => ({
  getZapReceiptCapability: mocks.zapCapability
}))

// Keep the real eligibility rule (`lncurlHealTarget`); stub only the calls
// that would mint a wallet over the network.
vi.mock('@/lib/wallet/lncurl-wallet', async importActual => ({
  ...(await importActual<typeof import('@/lib/wallet/lncurl-wallet')>()),
  createLncurlRemoteWallet: mocks.createLncurlRemoteWallet,
  reviveDeadCourtesyWallet: mocks.reviveDeadCourtesyWallet
}))

vi.mock('@/lib/wallet/primary-wallet', async importActual => ({
  ...(await importActual<typeof import('@/lib/wallet/primary-wallet')>()),
  syncPrimaryRemoteWalletFlag: mocks.syncPrimaryRemoteWalletFlag,
  getPrimaryRemoteWalletForUser: mocks.getPrimaryRemoteWalletForUser
}))

vi.mock('@/lib/wallet/last-balance', () => ({
  readWalletBalance: mocks.readWalletBalance,
  holdsProtectedBalance: mocks.holdsProtectedBalance
}))

import { GET } from '@/app/api/lud16/[username]/cb/route'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'

function nwcUri(key: string) {
  return `nostr+walletconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`
}

const WALLET = {
  id: 'wallet-1',
  type: 'NWC' as const,
  status: 'ACTIVE' as const,
  config: { connectionString: nwcUri('a'), mode: 'SEND_RECEIVE' }
}
const FRESH_LNCURL_WALLET = {
  id: 'wallet-fresh',
  type: 'NWC' as const,
  status: 'ACTIVE' as const,
  config: {
    connectionString: nwcUri('c'),
    mode: 'SEND_RECEIVE',
    provider: 'lncurl'
  }
}
const LNCURL_ON = {
  domain: 'test.com',
  endpoint: 'https://app.test.com',
  lncurl_enabled: 'true',
  lncurl_auto_create: 'true',
  lncurl_auto_recreate: 'true'
}

function mockAddress(overrides: Record<string, unknown> = {}) {
  vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
    username: 'alice',
    mode: 'CUSTOM_NWC',
    redirect: null,
    isPrimary: false,
    remoteWallet: WALLET,
    user: { id: 'user-1', pubkey: 'f'.repeat(64), nostrIdentities: [] },
    ...overrides
  } as never)
}

function callback(searchParams: Record<string, string>) {
  return GET(
    createNextRequest('/api/lud16/alice/cb', { searchParams }),
    createParamsPromise({ username: 'alice' })
  )
}

/** The refusal as an LNURL wallet reads it: `{ status: 'ERROR', reason }`. */
async function errorMessage(res: Response): Promise<string | undefined> {
  const body = (await res.json()) as { status?: string; reason?: string }
  expect(body.status).toBe('ERROR')
  return body.reason
}

/** A signed NIP-57 kind:9734 request for `amountMsats`, as the query carries it. */
function zapRequest(amountMsats: number): string {
  const secretKey = generateSecretKey()
  return JSON.stringify(
    finalizeEvent(
      {
        kind: 9734,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [
          ['p', getPublicKey(secretKey)],
          ['amount', String(amountMsats)],
          ['relays', 'wss://relay.example']
        ]
      },
      secretKey
    )
  )
}

/** A signed invoice whose description hash commits to `descriptionHash`. */
function invoiceCommittingTo(descriptionHash: string, amountMsats: number) {
  const paymentHash = crypto.randomBytes(32).toString('hex')
  const encoded = b11.encode({
    millisatoshis: String(amountMsats),
    timestamp: Math.floor(Date.now() / 1000),
    tags: [
      { tagName: 'payment_hash', data: paymentHash },
      {
        tagName: 'payment_secret',
        data: crypto.randomBytes(32).toString('hex')
      },
      { tagName: 'purpose_commit_hash', data: descriptionHash },
      { tagName: 'expire_time', data: 600 }
    ]
  })
  const { paymentRequest } = b11.sign(encoded, crypto.randomBytes(32))
  if (!paymentRequest) throw new Error('failed to sign test invoice')
  return { bolt11: paymentRequest, paymentHash }
}

/** What the fake wallet answers for one make_invoice. */
function minted(
  invoice: { bolt11: string; paymentHash: string },
  amountMsats: number
) {
  return {
    bolt11: invoice.bolt11,
    paymentHash: invoice.paymentHash,
    amountSats: Math.floor(amountMsats / 1000),
    amountMsats,
    description: '',
    expiresAt: null
  }
}

function storedInvoice() {
  return vi.mocked(prismaMock.invoice.create).mock.calls[0][0].data
}

beforeEach(() => {
  resetPrismaMock()
  for (const mock of Object.values(mocks)) mock.mockReset()
  mockAddress()
  mocks.getSettings.mockResolvedValue({
    domain: 'test.com',
    endpoint: 'https://app.test.com'
  })
  mocks.driverForWallet.mockImplementation((wallet: { config: unknown }) => ({
    driver: { makeInvoice: mocks.mint },
    config: wallet.config
  }))
  // An honest wallet: a fresh invoice for exactly the amount asked.
  mocks.mint.mockImplementation(
    async (_config: unknown, input: { amountMsats: number }) =>
      minted(
        signedInvoice({ msats: String(input.amountMsats) }),
        input.amountMsats
      )
  )
  mocks.zapCapability.mockResolvedValue({
    lud21: true,
    nip57: true,
    receiptPubkey: 'e'.repeat(64),
    reason: null
  })
  mocks.reviveDeadCourtesyWallet.mockResolvedValue(null)
  mocks.readWalletBalance.mockRejectedValue(new Error('wallet silent'))
  mocks.holdsProtectedBalance.mockResolvedValue(false)
  vi.mocked(prismaMock.invoice.create).mockImplementation((async ({
    data
  }: {
    data: Record<string, unknown>
  }) => ({ id: 'invoice-1', ...data })) as never)
})

describe('GET /api/lud16/[username]/cb — NIP-57 zap invoices', () => {
  it.each([
    {
      name: 'the listener cannot observe settlement',
      reason: 'NIP-57 requires the NWC listener to detect settlement.',
      message: 'NIP-57 requires the NWC listener to detect settlement.'
    },
    {
      name: 'no reason is given',
      reason: null,
      message: 'NIP-57 zap receipts are unavailable'
    }
  ])(
    'refuses a zap before asking the wallet for an invoice when $name',
    async ({ reason, message }) => {
      mocks.zapCapability.mockResolvedValue({
        lud21: true,
        nip57: false,
        receiptPubkey: null,
        reason
      })

      const res = await callback({ amount: '10000', nostr: zapRequest(10_000) })

      expect(res.status).toBe(503)
      expect(await errorMessage(res)).toBe(message)
      expect(mocks.mint).not.toHaveBeenCalled()
      expect(prismaMock.invoice.create).not.toHaveBeenCalled()
    }
  )

  it('commits the zap request into the invoice and stores it with the invoice', async () => {
    const nostr = zapRequest(10_000)
    const descriptionHash = crypto
      .createHash('sha256')
      .update(nostr)
      .digest('hex')
    const invoice = invoiceCommittingTo(descriptionHash, 10_000)
    mocks.mint.mockResolvedValue(minted(invoice, 10_000))

    const res = await callback({ amount: '10000', nostr })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      pr: invoice.bolt11,
      routes: [],
      verify: `https://app.test.com/api/lud16/alice/verify/${invoice.paymentHash}`
    })
    // The wallet was asked for an invoice bound to this exact zap request.
    expect(mocks.mint.mock.calls[0][1]).toMatchObject({
      amountMsats: 10_000,
      descriptionHash
    })
    expect(storedInvoice()).toMatchObject({
      bolt11: invoice.bolt11,
      paymentHash: invoice.paymentHash,
      amountMsats: BigInt(10_000),
      status: 'PENDING',
      purpose: 'LUD16_PAYMENT',
      remoteWalletId: 'wallet-1',
      zapRequestJson: nostr
    })
  })

  it('refuses the invoice when the wallet did not commit the zap request into it', async () => {
    // Default fake wallet: right amount, but a plain description.
    const res = await callback({ amount: '10000', nostr: zapRequest(10_000) })

    expect(res.status).toBe(503)
    expect(await errorMessage(res)).toBe(
      'Wallet did not commit the zap request into the invoice'
    )
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('refuses a zap invoice the wallet reports for another amount', async () => {
    const nostr = zapRequest(10_000)
    const descriptionHash = crypto
      .createHash('sha256')
      .update(nostr)
      .digest('hex')
    mocks.mint.mockResolvedValue(
      minted(invoiceCommittingTo(descriptionHash, 10_000), 9_000)
    )

    const res = await callback({ amount: '10000', nostr })

    expect(res.status).toBe(503)
    expect(await errorMessage(res)).toBe(
      'Wallet returned an invoice with the wrong amount'
    )
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('rejects a zap request signed for a different amount than the callback', async () => {
    const res = await callback({ amount: '10000', nostr: zapRequest(21_000) })

    expect(res.status).toBe(400)
    expect(await errorMessage(res)).toBe(
      'Zap request amount does not match callback amount'
    )
    expect(mocks.mint).not.toHaveBeenCalled()
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })
})

describe('GET /api/lud16/[username]/cb — a wallet that fails to mint', () => {
  it('answers 503 and stores nothing when the wallet returns no invoice', async () => {
    mocks.mint.mockResolvedValue(
      minted({ bolt11: '', paymentHash: 'a'.repeat(64) }, 10_000)
    )

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(503)
    expect(await res.json()).not.toHaveProperty('pr')
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('does not report an unexpected mint failure as an unavailable wallet', async () => {
    mocks.mint.mockRejectedValue(new TypeError('undefined is not a function'))

    const res = await callback({ amount: '10000' })

    // A bug in our own code, not an upstream outage: 500, never a 503.
    expect(res.status).toBe(500)
    expect(mocks.createLncurlRemoteWallet).not.toHaveBeenCalled()
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('does not replace a failing LNCurl wallet whose row no longer exists', async () => {
    mockAddress({
      remoteWallet: {
        ...WALLET,
        config: { ...WALLET.config, provider: 'lncurl' }
      }
    })
    mocks.getSettings.mockResolvedValue(LNCURL_ON)
    mocks.mint.mockRejectedValue(new DriverRemoteError('relay timeout'))
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(503)
    expect(await errorMessage(res)).toBe('Wallet is currently unavailable')
    expect(mocks.createLncurlRemoteWallet).not.toHaveBeenCalled()
    expect(mocks.mint).toHaveBeenCalledTimes(1)
  })

  it('refuses a re-issued payment hash that is on file without a wallet', async () => {
    vi.mocked(prismaMock.invoice.create).mockRejectedValue(
      Object.assign(new Error('Unique constraint'), { code: 'P2002' })
    )
    // Same owner and still PENDING, but recorded for no wallet: not the same
    // issuer, so the existing row must not be refreshed with this bolt11.
    vi.mocked(prismaMock.invoice.findUnique).mockResolvedValue({
      id: 'invoice-old',
      purpose: 'LUD16_PAYMENT',
      status: 'PENDING',
      userId: 'user-1',
      remoteWalletId: null
    } as never)

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(503)
    expect(await errorMessage(res)).toBe('Wallet returned an invalid invoice')
    expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
  })
})

describe('GET /api/lud16/[username]/cb — LNCurl wallet provisioned on the invoice request', () => {
  beforeEach(() => {
    mocks.getSettings.mockResolvedValue(LNCURL_ON)
    mocks.createLncurlRemoteWallet.mockResolvedValue(FRESH_LNCURL_WALLET)
  })

  it('binds a wallet-less primary address to the new wallet and invoices through it', async () => {
    mockAddress({ remoteWallet: null, isPrimary: true })

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(200)
    expect(
      vi.mocked(prismaMock.lightningAddress.update).mock.calls[0][0].data
    ).toEqual({ remoteWalletId: 'wallet-fresh' })
    expect(mocks.syncPrimaryRemoteWalletFlag).toHaveBeenCalledWith('user-1')
    expect(mocks.mint.mock.calls[0][0]).toEqual(FRESH_LNCURL_WALLET.config)
    // The wallet that minted is the one later asked whether it settled.
    expect(storedInvoice()).toMatchObject({ remoteWalletId: 'wallet-fresh' })
    expect(mocks.emit.mock.calls.map(([event]) => event.type)).toEqual(
      expect.arrayContaining(['listener:updated', 'addresses:updated'])
    )
  })

  it('replaces a dead bound LNCurl wallet, revoking it, without rebinding the address itself', async () => {
    mockAddress({
      remoteWallet: {
        ...WALLET,
        id: 'wallet-dead',
        status: 'DEAD',
        config: { ...WALLET.config, provider: 'lncurl' }
      }
    })

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(200)
    expect(mocks.createLncurlRemoteWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        previousWalletId: 'wallet-dead',
        revokePrevious: true
      })
    )
    // Re-pointing the bindings is the provisioner's job in this case.
    expect(prismaMock.lightningAddress.update).not.toHaveBeenCalled()
    expect(storedInvoice()).toMatchObject({ remoteWalletId: 'wallet-fresh' })
  })

  it('answers 503 without minting when provisioning fails', async () => {
    mockAddress({ remoteWallet: null })
    mocks.createLncurlRemoteWallet.mockRejectedValue(
      new Error('lncurl rate limited')
    )

    const res = await callback({ amount: '10000' })

    expect(res.status).toBe(503)
    expect(await errorMessage(res)).toBe('Wallet is currently unavailable')
    expect(mocks.mint).not.toHaveBeenCalled()
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })
})
