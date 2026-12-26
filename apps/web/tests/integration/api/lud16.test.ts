import { Resolver } from 'node:dns/promises'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createLightningAddressFixture } from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const { createProxyPayRequestMock } = vi.hoisted(() => ({
  createProxyPayRequestMock: vi.fn()
}))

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
    jwt: { secret: 'test-lud16-jwt-secret-0123456789abcdef' },
    nwcVault: {
      secret: 'test-lud16-nwc-vault-secret-0123456789abcdef',
      enabled: true
    }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: {
    lud16: { bucket: 'lud16' },
    lud16Callback: { bucket: 'lud16Callback' }
  }
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn()
}))

// The cached-avatar embed reads the Nostr profile-image cache + disk; stub it so
// the metadata route stays a pure unit. Its own logic is covered in
// tests/unit/lib/nostr/lud16-avatar.test.ts.
vi.mock('@/lib/nostr/lud16-avatar', () => ({
  getLud16AvatarMetadataEntry: vi.fn().mockResolvedValue(null),
  warmNostrProfileForLud16: vi.fn()
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: vi.fn() }
}))

const { fetchDestinationPayRequest, fetchDestinationMetadata } = vi.hoisted(
  () => ({
    fetchDestinationPayRequest: vi.fn(),
    fetchDestinationMetadata: vi.fn()
  })
)
vi.mock('@/lib/proxy/lnurl', () => ({
  isPrivateNetworkAddress: () => false,
  fetchDestinationPayRequest,
  fetchDestinationMetadata
}))

const getActiveProxyConfigMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/proxy/config', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/config')>()),
  getActiveProxyConfig: getActiveProxyConfigMock
}))

// Real capability by default; a test sets an implementation to force one.
const getZapCapabilityMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/nostr/zap-receipts', async importActual => {
  const actual = await importActual<typeof import('@/lib/nostr/zap-receipts')>()
  return {
    ...actual,
    getAdvertisedZapReceiptCapability: () =>
      getZapCapabilityMock.getMockImplementation()
        ? getZapCapabilityMock()
        : actual.getAdvertisedZapReceiptCapability()
  }
})

vi.mock('@/lib/proxy/pay-request', () => ({
  createProxyPayRequest: createProxyPayRequestMock
}))

const resolveWalletRouteHarness = vi.hoisted(() => ({
  mock: vi.fn(),
  restoreActual: () => {
    /* assigned after the module mock loads */
  }
}))
vi.mock('@/lib/wallet/resolve-payment-route', async importActual => {
  const actual =
    await importActual<typeof import('@/lib/wallet/resolve-payment-route')>()
  resolveWalletRouteHarness.restoreActual = () => {
    resolveWalletRouteHarness.mock.mockImplementation(actual.resolveWalletRoute)
  }
  resolveWalletRouteHarness.restoreActual()
  return {
    ...actual,
    resolveWalletRoute: resolveWalletRouteHarness.mock
  }
})

// LNCurl re-provisioning is exercised in dedicated suites; here we stub it so
// the cb route's self-heal branch is testable without a network call.
// Keep the real `lncurlHealTarget` (pure eligibility logic the LUD-16 routes
// call before 404ing / self-healing) and stub only the network+DB writer.
vi.mock('@/lib/wallet/lncurl-wallet', async importActual => ({
  ...(await importActual<typeof import('@/lib/wallet/lncurl-wallet')>()),
  createLncurlRemoteWallet: vi.fn(),
  // The real helper calls createLncurlRemoteWallet internally, so the export
  // stub above would not stop a live mint. Stub the helper the routes call.
  reviveDeadCourtesyWallet: vi.fn()
}))

// The replace-on-failure guard dials get_balance and sums received invoices.
// Default: the wallet is silent and empty, so replacement proceeds.
vi.mock('@/lib/wallet/last-balance', () => ({
  readWalletBalance: vi.fn(),
  holdsProtectedBalance: vi.fn(),
  recordWalletBalance: vi.fn()
}))

// The cb route now mints through the driver registry → NWC driver →
// `getServerNwcClient` → `@getalby/sdk` NWCClient.makeInvoice. Mock the
// NWCClient so we never touch a relay; the response shape mirrors NIP-47
// `make_invoice` (msats, expiry in unix seconds).
// The callback decodes the returned bolt11 and requires it to be exactly the
// invoice it asked for, so the fake wallet remembers what it was asked and the
// decoder mock below reports that amount / description hash back.
const minted = vi.hoisted(() => ({
  amountMsats: 100_000,
  descriptionHash: undefined as string | undefined
}))
const makeInvoiceMock = vi
  .fn()
  .mockImplementation(
    async (args: { amount: number; description_hash?: string }) => {
      minted.amountMsats = args.amount
      minted.descriptionHash = args.description_hash
      return {
        invoice: 'lnbc100n1test',
        payment_hash: 'a'.repeat(64),
        amount: args.amount,
        description: '',
        expires_at: 1_700_000_600
      }
    }
  )

// The invoices here are placeholders, so the signature check is stubbed; a
// test makes it throw to stand for an invoice that does not decode.
vi.mock('@/lib/invoice-signature', () => ({
  recoverInvoiceNodeKey: vi.fn(() => '02' + '11'.repeat(32))
}))
const nwcCtorMock = vi.fn()

vi.mock('@getalby/sdk', () => {
  class FakeNWCClient {
    constructor(opts: { nostrWalletConnectUrl: string }) {
      nwcCtorMock(opts)
    }
    makeInvoice = makeInvoiceMock
    close = vi.fn()
  }
  return { NWCClient: FakeNWCClient }
})

vi.mock('light-bolt11-decoder', () => ({
  decode: vi.fn(() => ({
    sections: [
      { name: 'amount', value: String(minted.amountMsats) },
      { name: 'timestamp', value: 1_700_000_000 },
      { name: 'expiry', value: 600 },
      { name: 'payment_hash', value: 'a'.repeat(64) },
      ...(minted.descriptionHash
        ? [{ name: 'description_hash', value: minted.descriptionHash }]
        : [])
    ]
  }))
}))

import {
  GET as Lud16Get,
  OPTIONS as Lud16Options
} from '@/app/api/lud16/[username]/route'
import { getLud16AvatarMetadataEntry } from '@/lib/nostr/lud16-avatar'
import {
  GET as Lud16CbGet,
  OPTIONS as Lud16CbOptions
} from '@/app/api/lud16/[username]/cb/route'
import { LNURL_VERIFY_USERNAME } from '@/lib/domain-onboarding'
import { closeAllServerNwcClients } from '@/lib/wallet/drivers/nwc-client-cache'
import { getSettings } from '@/lib/settings'
import {
  createLncurlRemoteWallet,
  reviveDeadCourtesyWallet
} from '@/lib/wallet/lncurl-wallet'
import { DEV_ADMIN_USER_ID } from '@/lib/dev-identity'
import { resetAdvertisedZapReceiptCapability } from '@/lib/nostr/zap-receipts'
import { logger } from '@/lib/logger'
import { rateLimit } from '@/lib/middleware/rate-limit'
import { selfCallHeaders } from '@/lib/proxy/self-call'
import { TooManyRequestsError } from '@/types/server/errors'
import { MAX_INVOICE_AMOUNT_MSATS } from '@/lib/lud16-limits'
import {
  holdsProtectedBalance,
  readWalletBalance
} from '@/lib/wallet/last-balance'

function nwcUri(walletKey: string, secret: string, relay: string): string {
  return `nostr+walletconnect://${walletKey.repeat(64)}?relay=${encodeURIComponent(`wss://${relay}`)}&secret=${secret.repeat(64)}`
}

const DEFAULT_NWC_URI = nwcUri('a', 'b', 'default.relay.test')
const BOUND_NWC_URI = nwcUri('c', 'd', 'bound.relay.test')
const DEAD_LNCURL_NWC_URI = nwcUri('e', 'f', 'dead-lncurl.relay.test')
const FRESH_LNCURL_NWC_URI = nwcUri('f', 'e', 'fresh-lncurl.relay.test')
/** A user's primary-address RemoteWallet. */
const DEFAULT_WALLET = {
  id: 'wallet-default',
  type: 'NWC' as const,
  config: { connectionString: DEFAULT_NWC_URI, mode: 'SEND_RECEIVE' },
  status: 'ACTIVE' as const
}

function mockPrimaryAddressWallet(
  wallet:
    (typeof DEFAULT_WALLET & Record<string, unknown>) | null = DEFAULT_WALLET
) {
  vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(
    wallet
      ? ({
          mode: 'CUSTOM_NWC',
          remoteWalletId: wallet.id,
          remoteWallet: wallet
        } as any)
      : null
  )
}

beforeEach(() => {
  resetPrismaMock()
  // No payments received: the archive balance guard sees an empty wallet.
  vi.mocked(prismaMock.invoice.aggregate).mockResolvedValue({
    _sum: { amountSats: null }
  } as never)
  vi.clearAllMocks()
  vi.mocked(readWalletBalance).mockRejectedValue(new Error('wallet silent'))
  vi.mocked(holdsProtectedBalance).mockResolvedValue(false)
  vi.mocked(prismaMock.remoteWallet.findUnique).mockImplementation((async ({
    where
  }: {
    where: { id: string }
  }) => ({
    id: where.id,
    type: 'NWC',
    config: {},
    lastBalanceSats: null,
    lastBalanceAt: null
  })) as never)
  resolveWalletRouteHarness.restoreActual()
  // Sane default so every route that reads settings gets an object, not
  // `undefined`. The LUD-16 routes now consult the `lncurl_*` flags before
  // 404ing an unroutable address (lazy auto-heal), so the 404 paths exercise
  // `getSettings` too. With no lncurl flags here, auto-heal stays off and those
  // 404 assertions hold; tests that need auto-heal override this.
  vi.mocked(getSettings).mockResolvedValue({
    domain: 'test.com',
    endpoint: 'https://app.test.com'
  })
  createProxyPayRequestMock.mockResolvedValue({
    invoiceId: 'proxy-invoice-1',
    proxyPaymentId: 'proxy-payment-1',
    bolt11: 'lnbc100n1proxy',
    paymentHash: 'b'.repeat(64)
  })
  // The driver caches one NWCClient per connection string; clear it so each
  // test's `nwcCtorMock` assertions see a fresh constructor call rather than
  // a cache hit from a prior test.
  closeAllServerNwcClients()
  mockPrimaryAddressWallet()
  vi.mocked(reviveDeadCourtesyWallet).mockResolvedValue(null)
  resetAdvertisedZapReceiptCapability()
  getZapCapabilityMock.mockReset()
  getActiveProxyConfigMock.mockResolvedValue(null)
})

describe('GET /api/lud16/[username]', () => {
  it('allows cross-origin discovery and callback preflights', () => {
    for (const response of [Lud16Options(), Lud16CbOptions()]) {
      expect(response.status).toBe(204)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain(
        'GET'
      )
    }
  })

  it('returns a verification pay request without a real address', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'example.com',
      endpoint: 'https://gateway.example.com'
    })

    const req = createNextRequest(`/api/lud16/${LNURL_VERIFY_USERNAME}`, {
      searchParams: { probe: 'probe-123' }
    })
    const res = await Lud16Get(
      req,
      createParamsPromise({ username: LNURL_VERIFY_USERNAME })
    )
    const body: any = await assertResponse(res, 200)

    expect(prismaMock.lightningAddress.findUnique).not.toHaveBeenCalled()
    expect(body.status).toBe('OK')
    expect(body.tag).toBe('payRequest')
    expect(body.callback).toBe(
      `https://gateway.example.com/api/lud16/${LNURL_VERIFY_USERNAME}/cb?probe=probe-123`
    )
    expect(body.metadata).toContain('probe-123')
    expect(res.headers.get('Cache-Control')).toBeNull()
  })

  it('returns LUD-06 pay response for valid username', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com'
    })

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))
    const body: any = await assertResponse(res, 200)

    expect(body.status).toBe('OK')
    expect(body.tag).toBe('payRequest')
    expect(body.callback).toContain('/api/lud16/alice/cb')
    expect(body.minSendable).toBe(1000)
    expect(body.maxSendable).toBe(1000000000)
    expect(body.commentAllowed).toBe(200)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    // Per-address, never per-payer: a CDN may share it briefly.
    expect(res.headers.get('Cache-Control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=300'
    )
    // The primary wallet was read on every lookup and never used.
    expect(prismaMock.lightningAddress.findFirst).not.toHaveBeenCalled()
  })

  it('is not cached when the callback host came from the request', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({})

    const res = await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )

    await assertResponse(res, 200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('reads the zap signer once across repeated lookups', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', pubkey: null }
    } as any)

    for (let i = 0; i < 3; i++) {
      const res = await Lud16Get(
        createNextRequest('/api/lud16/alice'),
        createParamsPromise({ username: 'alice' })
      )
      await assertResponse(res, 200)
    }

    expect(prismaMock.proxyServiceConfig.findUnique).toHaveBeenCalledTimes(1)
  })

  it('labels text/identifier with the address domain, not the API endpoint host', async () => {
    // Regression: domain and endpoint point at different hosts (the API
    // gateway case) — text/identifier must say the domain, not the endpoint.
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'looker',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'lawallet.io',
      endpoint: 'https://beta.lawallet.io'
    })

    const req = createNextRequest('/api/lud16/looker')
    const res = await Lud16Get(req, createParamsPromise({ username: 'looker' }))
    const body: any = await assertResponse(res, 200)

    const metadata = JSON.parse(body.metadata)
    expect(metadata).toContainEqual(['text/identifier', 'looker@lawallet.io'])
    expect(body.callback).toContain('https://beta.lawallet.io')
  })

  it('embeds the cached Nostr avatar as a base64 image in the metadata', async () => {
    vi.mocked(getLud16AvatarMetadataEntry).mockResolvedValue([
      'image/png;base64',
      'aGVsbG8='
    ])
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: {
        id: 'user-1',
        pubkey: 'a'.repeat(64),
        remoteWallets: [DEFAULT_WALLET]
      }
    } as any)

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))
    const body: any = await assertResponse(res, 200)

    const metadata = JSON.parse(body.metadata)
    expect(metadata).toContainEqual(['image/png;base64', 'aGVsbG8='])
    expect(metadata).toContainEqual([
      'text/identifier',
      expect.stringContaining('alice@')
    ])
    expect(getLud16AvatarMetadataEntry).toHaveBeenCalledWith('a'.repeat(64))
  })

  it('returns 404 for nonexistent username', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/lud16/nonexistent')
    const res = await Lud16Get(
      req,
      createParamsPromise({ username: 'nonexistent' })
    )

    expect(res.status).toBe(404)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    // An error must never be pinned at the edge.
    expect(res.headers.get('Cache-Control')).toBeNull()
  })

  it('returns 404 when user has no NWC configured', async () => {
    mockPrimaryAddressWallet(null)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))

    expect(res.status).toBe(404)
  })

  it('serves a callback (200) for a no-wallet address when LNCurl auto-recreate is on, without provisioning', async () => {
    mockPrimaryAddressWallet(null)
    // pelo's exact case: no wallet at all. Instead of 404, the
    // lookup promises a callback — the wallet is minted lazily in /cb.
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'pelo',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true'
    })

    const req = createNextRequest('/api/lud16/pelo')
    const res = await Lud16Get(req, createParamsPromise({ username: 'pelo' }))
    const body: any = await assertResponse(res, 200)

    expect(body.tag).toBe('payRequest')
    expect(body.callback).toContain('/api/lud16/pelo/cb')
    // A bare lookup must never mint a wallet.
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('handles case-insensitive username lookup', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com'
    })

    const req = createNextRequest('/api/lud16/Alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'Alice' }))

    expect(res.status).toBe(200)
    expect(prismaMock.lightningAddress.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'alice' } })
    )
  })

  it('returns 404 for IDLE addresses even if a working NWC exists', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'IDLE',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))

    expect(res.status).toBe(404)
  })

  it('serves a callback for an IDLE primary whose courtesy LNCurl wallet died', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      isPrimary: true,
      mode: 'IDLE',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1', pubkey: 'ab'.repeat(32), allowVouchers: false }
    } as any)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      mode: 'IDLE',
      remoteWallet: null
    } as any)
    vi.mocked(prismaMock.remoteWallet.findFirst).mockImplementation(
      (async (args: { where?: { status?: string } }) => {
        if (args?.where?.status === 'DEAD') {
          return {
            id: 'wallet-dead',
            status: 'DEAD',
            config: { provider: 'lncurl' }
          }
        }
        return null
      }) as never
    )
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true'
    })

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))
    const body: any = await assertResponse(res, 200)

    expect(body.tag).toBe('payRequest')
    expect(body.callback).toContain('/api/lud16/alice/cb')
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('returns 404 for an IDLE primary when courtesy replacement is off', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      isPrimary: true,
      mode: 'IDLE',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1', pubkey: 'ab'.repeat(32) }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'false'
    })

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))

    expect(res.status).toBe(404)
  })

  it('returns 404 for ALIAS addresses without a redirect target', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'ALIAS',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))

    expect(res.status).toBe(404)
  })

  it('proxies the remote LUD-16 response for ALIAS mode', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'ALIAS',
      redirect: 'bob@other.com',
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)

    const remoteBody = {
      status: 'OK',
      tag: 'payRequest',
      callback: 'https://other.com/lnurlp/bob/cb',
      minSendable: 1000,
      maxSendable: 1000000,
      metadata: '[["text/plain","Bob"]]'
    }
    fetchDestinationPayRequest.mockResolvedValueOnce(remoteBody)

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))

    expect(res.status).toBe(200)
    // Goes through the guarded fetcher (HTTPS-only, SSRF-checked), not a bare
    // global fetch, and the document is proxied verbatim.
    expect(fetchDestinationPayRequest).toHaveBeenCalledWith('bob@other.com')
    const body: any = await res.json()
    expect(body.callback).toBe('https://other.com/lnurlp/bob/cb')
    expect(body.tag).toBe('payRequest')
  })

  it('returns 404 when the ALIAS remote LUD-16 fetch fails', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'ALIAS',
      redirect: 'bob@other.com',
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)
    fetchDestinationPayRequest.mockRejectedValueOnce(
      new Error('Destination LNURL returned HTTP 503')
    )

    const req = createNextRequest('/api/lud16/alice')
    const res = await Lud16Get(req, createParamsPromise({ username: 'alice' }))
    expect(res.status).toBe(404)
  })

  // ─── ALIAS self-cycle detection (followLocalAliases) ─────────────────────
  // An ALIAS that points back at this same instance via any DNS name that
  // routes here must be caught by the in-DB visited set, not re-fetched over
  // HTTPS into this same handler. The detector folds the request's arrival
  // host into `localBlockedHosts` so the instance is recognised as local
  // regardless of which hostname the request came in on (a custom
  // `endpoint`/`domain` plus a platform default host both route here).

  it('serves a cacheable proxy payRequest with the receipt signer and remote images', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@remote.example',
      remoteWallet: null,
      user: { id: 'user-1', pubkey: null }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      listener_enabled: 'true',
      listener_url: 'http://listener.test',
      listener_auth_secret: 's'.repeat(32)
    })
    getActiveProxyConfigMock.mockResolvedValue({
      row: { feeBps: 100, receiptPubkey: 'e'.repeat(64) },
      receiptPrivateKey: 'f'.repeat(64)
    })
    fetchDestinationMetadata.mockResolvedValue({
      minSendable: 1000,
      maxSendable: 1_000_000,
      commentAllowed: 500,
      metadata: JSON.stringify([
        ['text/plain', 'remote'],
        ['image/png;base64', 'AAAA']
      ])
    })

    const res = await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(res.headers.get('Cache-Control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=300'
    )
    expect(body.callback).toBe('https://app.test.com/api/lud16/alice/cb')
    expect(body.allowsNostr).toBe(true)
    expect(body.nostrPubkey).toBe('e'.repeat(64))
    expect(body.commentAllowed).toBe(200)
    expect(JSON.parse(body.metadata)).toContainEqual([
      'image/png;base64',
      'AAAA'
    ])
  })

  // Communities proxy `/.well-known/lnurlp/*` from their own domain, so all of
  // a domain's payers share the proxy's address.
  it('does not rate limit lookups per IP', async () => {
    vi.mocked(rateLimit).mockClear()

    await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )

    expect(rateLimit).not.toHaveBeenCalled()
  })

  it('never advertises a proxy maximum the invoice table cannot hold', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@remote.example',
      remoteWallet: null,
      user: { id: 'user-1', pubkey: null }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      listener_enabled: 'true',
      listener_url: 'http://listener.test',
      listener_auth_secret: 's'.repeat(32)
    })
    getActiveProxyConfigMock.mockResolvedValue({
      row: { feeBps: 100, receiptPubkey: null },
      receiptPrivateKey: null
    })
    fetchDestinationMetadata.mockResolvedValue({
      minSendable: 1000,
      maxSendable: 5_000_000_000_000,
      metadata: '[]'
    })

    const res = await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.maxSendable).toBe(MAX_INVOICE_AMOUNT_MSATS)
  })

  it('omits zap fields and comments from a proxy payRequest without a receipt signer', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@remote.example',
      remoteWallet: null,
      user: { id: 'user-1', pubkey: null }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      listener_enabled: 'true',
      listener_url: 'http://listener.test',
      listener_auth_secret: 's'.repeat(32)
    })
    getActiveProxyConfigMock.mockResolvedValue({
      row: { feeBps: 100, receiptPubkey: null },
      receiptPrivateKey: null
    })
    fetchDestinationMetadata.mockResolvedValue({
      minSendable: 1000,
      maxSendable: 1_000_000,
      metadata: JSON.stringify([['text/plain', 'remote']])
    })

    const res = await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.commentAllowed).toBe(0)
    expect(body).not.toHaveProperty('allowsNostr')
    expect(body).not.toHaveProperty('nostrPubkey')
  })

  it('advertises zaps and vouchers on a wallet payRequest when both are on', async () => {
    const receiptPubkey = 'e'.repeat(64)
    getZapCapabilityMock.mockResolvedValue({
      lud21: true,
      nip57: true,
      receiptPubkey,
      reason: null
    })
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', pubkey: null, allowVouchers: true }
    } as any)

    const res = await Lud16Get(
      createNextRequest('/api/lud16/alice'),
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.allowsNostr).toBe(true)
    expect(body.nostrPubkey).toBe(receiptPubkey)
    expect(body.allowVouchers).toBe(true)
  })

  it('offers USDT on Polygon and serves its address the way Tether Wallet asks', async () => {
    const USDT = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      usdtPolygonAddress: USDT,
      user: { id: 'user-1', pubkey: null, allowVouchers: false }
    } as any)
    const get = (q = '') =>
      Lud16Get(
        createNextRequest(`/api/lud16/alice${q}`),
        createParamsPromise({ username: 'alice' })
      )

    const body: any = await assertResponse(await get(), 200)
    expect(body.settlementOptions).toEqual([
      { settlementLayer: 'polygon', assets: [{ identifier: 'USDT' }] }
    ])

    const res = await get(
      '?amount=1&settlementLayer=polygon&settlementAsset=USDT'
    )
    expect(await assertResponse(res, 200)).toEqual({ pr: USDT, routes: [] })
    expect(res.headers.get('Cache-Control')).toBeNull()

    expect(
      (await get('?amount=1&settlementLayer=tron&settlementAsset=USDT')).status
    ).toBe(404)
  })

  it('advertises no settlement options without a USDT address', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      usdtPolygonAddress: null,
      user: { id: 'user-1', pubkey: null, allowVouchers: false }
    } as any)
    const body: any = await assertResponse(
      await Lud16Get(
        createNextRequest('/api/lud16/alice'),
        createParamsPromise({ username: 'alice' })
      ),
      200
    )
    expect(body.settlementOptions).toBeUndefined()
  })

  describe('ALIAS self-cycle detection (followLocalAliases)', () => {
    afterEach(() => {
      // mockImplementation recurses/throws persistently; reset so the next
      // test's `mockResolvedValueOnce`/`mockRejectedValueOnce` stays in control.
      vi.mocked(fetchDestinationPayRequest).mockReset()
    })

    it('detects a self-cycle via the configured endpoint host (control)', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'alice',
        mode: 'ALIAS',
        redirect: 'alice@app.test.com',
        nwcConnection: null,
        remoteWallet: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)
      fetchDestinationPayRequest.mockImplementation(async () => {
        throw new Error('fetch must NOT be called for a detected self-cycle')
      })

      const req = createNextRequest('https://app.test.com/api/lud16/alice')
      const res = await Lud16Get(
        req,
        createParamsPromise({ username: 'alice' })
      )

      expect(res.status).toBe(404)
      expect(fetchDestinationPayRequest).not.toHaveBeenCalled()
    })

    it('detects a self-cycle via an unconfigured host that routes to this instance', async () => {
      // Settings configure only app.test.com / test.com; alt.example.com is
      // NOT configured but routes to this same process (the PaaS default-host
      // case). Before the fix, the detector missed this and re-fetched.
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'alice',
        mode: 'ALIAS',
        redirect: 'alice@alt.example.com',
        nwcConnection: null,
        remoteWallet: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)
      fetchDestinationPayRequest.mockImplementation(async () => {
        throw new Error('fetch must NOT be called for a detected self-cycle')
      })

      // Request arrives via the unconfigured host.
      const req = createNextRequest('https://alt.example.com/api/lud16/alice')
      const res = await Lud16Get(
        req,
        createParamsPromise({ username: 'alice' })
      )

      expect(res.status).toBe(404)
      expect(fetchDestinationPayRequest).not.toHaveBeenCalled()
    })

    it('bounds a self-cycle to a single fetch when the trigger arrives via the configured host', async () => {
      // Scenario (b): the payer's request arrives via the configured endpoint,
      // so the first hop is not recognised as local yet — the handler issues
      // one outbound fetch, which re-enters the handler at the alt-host where
      // the cycle IS caught (404, no further fetch). The recursion is bounded
      // to depth 2 instead of amplifying once per level.
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'alice',
        mode: 'ALIAS',
        redirect: 'alice@alt.example.com',
        nwcConnection: null,
        remoteWallet: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)
      let fetchCalls = 0
      const MAX_SIM_DEPTH = 5 // stands in for FETCH_TIMEOUT_MS so a buggy
      // build can amplify but cannot hang the suite.
      fetchDestinationPayRequest.mockImplementation(async () => {
        fetchCalls++
        if (fetchCalls >= MAX_SIM_DEPTH) {
          throw new Error('simulated FETCH_TIMEOUT')
        }
        // Simulate the rewrite re-entering this same handler at the alt-host.
        const inner = await Lud16Get(
          createNextRequest('https://alt.example.com/api/lud16/alice'),
          createParamsPromise({ username: 'alice' })
        )
        if (inner.status !== 404) {
          throw new Error(`inner HTTP ${inner.status}`)
        }
        // The re-entered handler 404s, which surfaces upstream as a fetch
        // failure.
        throw new Error('Destination LNURL returned HTTP 404')
      })

      const req = createNextRequest('https://app.test.com/api/lud16/alice')
      const res = await Lud16Get(
        req,
        createParamsPromise({ username: 'alice' })
      )

      // Exactly one outbound fetch (depth-2 bound), and the outer 404s.
      expect(fetchCalls).toBe(1)
      expect(res.status).toBe(404)
    })

    it('still proxies a genuinely off-instance ALIAS even with an unconfigured arrival host', async () => {
      // No over-blocking: folding the arrival host in must not refuse a
      // redirect to a genuinely remote host.
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'alice',
        mode: 'ALIAS',
        redirect: 'bob@other.com',
        nwcConnection: null,
        remoteWallet: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)
      fetchDestinationPayRequest.mockResolvedValueOnce({
        status: 'OK',
        tag: 'payRequest',
        callback: 'https://other.com/lnurlp/bob/cb',
        minSendable: 1000,
        maxSendable: 1000000,
        metadata: '[["text/plain","Bob"]]'
      })

      // Request arrives via an unconfigured host that is NOT the redirect.
      const req = createNextRequest('https://alt.example.com/api/lud16/alice')
      const res = await Lud16Get(
        req,
        createParamsPromise({ username: 'alice' })
      )

      expect(res.status).toBe(200)
      expect(fetchDestinationPayRequest).toHaveBeenCalledWith('bob@other.com')
      const body: any = await res.json()
      expect(body.callback).toBe('https://other.com/lnurlp/bob/cb')
    })
  })
})

describe('GET /api/lud16/[username]/cb', () => {
  beforeEach(() => {
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com'
    })
  })

  it('creates invoice and returns payment request', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const { eventBus } = await import('@/lib/events/event-bus')
    vi.mocked(eventBus.emit).mockClear()

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.pr).toBe('lnbc100n1test')
    expect(body.routes).toEqual([])
    expect(body.verify).toBe(
      `https://app.test.com/api/lud16/alice/verify/${'a'.repeat(64)}`
    )
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    // Each invoice is unique to its payer.
    expect(res.headers.get('Cache-Control')).toBeNull()
    // The primary wallet only matters when an LNCurl mint fails.
    expect(prismaMock.lightningAddress.findFirst).not.toHaveBeenCalled()
    // A fresh invoice must announce itself on the bus so any connected
    // dashboard (address detail / admin home / invoices feed) refetches
    // without a manual reload.
    expect(eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'invoices:updated' })
    )
  })

  // The zap callback used to resolve the account's Nostr identity and reject
  // the zap when it could not be normalized. NIP-57 does not tie the `p` tag to
  // the address owner, so that resolution is gone — and an account whose stored
  // pubkey is unusable (the illustrative `npub1xyz…` local seed) can still be
  // zapped instead of returning 503.
  it('accepts a proxied NIP-57 zap without resolving the account identity', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'proxy',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@destination.example',
      remoteWallet: null,
      user: {
        id: DEV_ADMIN_USER_ID,
        pubkey: DEV_ADMIN_USER_ID,
        nostrIdentities: [{ pubkey: DEV_ADMIN_USER_ID }]
      }
    } as any)

    const req = createNextRequest('/api/lud16/proxy/cb', {
      searchParams: {
        amount: '100000',
        nostr: JSON.stringify({ kind: 9734 })
      }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'proxy' })
    )

    expect(res.status).toBe(200)
    expect(createProxyPayRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'proxy', amountMsats: 100_000 })
    )
  })

  it('returns 400 for a proxy callback with amount 0', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'proxy',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@destination.example',
      remoteWallet: null,
      user: {
        id: DEV_ADMIN_USER_ID,
        pubkey: DEV_ADMIN_USER_ID,
        nostrIdentities: [{ pubkey: DEV_ADMIN_USER_ID }]
      }
    } as any)

    const req = createNextRequest('/api/lud16/proxy/cb', {
      searchParams: { amount: '0' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'proxy' })
    )
    const body: any = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.message).toBe('Invalid payment amount')
    expect(createProxyPayRequestMock).not.toHaveBeenCalled()
  })

  it('rate limits callbacks on their own bucket', async () => {
    vi.mocked(rateLimit).mockRejectedValueOnce(
      new TooManyRequestsError('Rate limit exceeded', { retryAfter: 30 })
    )

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(429)
    expect(rateLimit).toHaveBeenCalledWith(req, { bucket: 'lud16Callback' })
    expect(prismaMock.lightningAddress.findUnique).not.toHaveBeenCalled()
  })

  it('keeps this instance’s own signed callbacks off the public limit', async () => {
    vi.mocked(rateLimit).mockClear()
    const options = { searchParams: { amount: '10000' } }
    const req = createNextRequest('/api/lud16/alice/cb', options)

    await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        ...options,
        headers: selfCallHeaders(new URL(req.url))
      }),
      createParamsPromise({ username: 'alice' })
    )

    expect(rateLimit).not.toHaveBeenCalled()
  })

  it('rate limits a callback whose proof was signed for another amount', async () => {
    vi.mocked(rateLimit).mockClear()
    const signedFor = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })

    await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '999000' },
        headers: selfCallHeaders(new URL(signedFor.url))
      }),
      createParamsPromise({ username: 'alice' })
    )

    expect(rateLimit).toHaveBeenCalledOnce()
  })

  // 9007199254740000 msats is the production request that reached the wallet
  // and then overflowed `Invoice.amountSats` (int4) with a 500.
  it.each(['999', '1000000001', '9007199254740000'])(
    'rejects amount %s outside the advertised range before touching a wallet',
    async amount => {
      mockPrimaryAddressWallet(null)
      // An unroutable address with LNCurl auto-recreate on: the callback
      // would provision a wallet here if the amount were checked any later.
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'pelo',
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWallet: null,
        nwcConnection: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)
      vi.mocked(getSettings).mockResolvedValue({
        domain: 'test.com',
        endpoint: 'https://app.test.com',
        lncurl_enabled: 'true',
        lncurl_auto_recreate: 'true'
      })

      const res = await Lud16CbGet(
        createNextRequest('/api/lud16/pelo/cb', { searchParams: { amount } }),
        createParamsPromise({ username: 'pelo' })
      )
      const body: any = await res.json()

      expect(res.status).toBe(400)
      expect(body.error.message).toBe('Amount is outside the allowed range')
      expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
      expect(reviveDeadCourtesyWallet).not.toHaveBeenCalled()
      expect(makeInvoiceMock).not.toHaveBeenCalled()
      expect(prismaMock.invoice.create).not.toHaveBeenCalled()
    }
  )

  it.each(['0', 'abc', '1e6', '-1000'])(
    'rejects malformed amount %s before touching a wallet',
    async amount => {
      mockPrimaryAddressWallet(null)
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
        username: 'pelo',
        mode: 'CUSTOM_NWC',
        redirect: null,
        remoteWallet: null,
        nwcConnection: null,
        user: { id: 'user-1', remoteWallets: [] }
      } as any)

      const res = await Lud16CbGet(
        createNextRequest('/api/lud16/pelo/cb', { searchParams: { amount } }),
        createParamsPromise({ username: 'pelo' })
      )
      const body: any = await res.json()

      expect(res.status).toBe(400)
      expect(body.error.message).toBe('Invalid payment amount')
      expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
      expect(makeInvoiceMock).not.toHaveBeenCalled()
    }
  )

  it('accepts both ends of the advertised range', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    for (const amount of ['1000', '1000000000']) {
      const res = await Lud16CbGet(
        createNextRequest('/api/lud16/alice/cb', { searchParams: { amount } }),
        createParamsPromise({ username: 'alice' })
      )
      expect(res.status).toBe(200)
    }
  })

  it('rejects a proxy callback above what an invoice row can hold', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'proxy',
      mode: 'PROXY_ALIAS',
      redirect: 'bob@destination.example',
      remoteWallet: null,
      user: {
        id: DEV_ADMIN_USER_ID,
        pubkey: DEV_ADMIN_USER_ID,
        nostrIdentities: [{ pubkey: DEV_ADMIN_USER_ID }]
      }
    } as any)

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/proxy/cb', {
        searchParams: { amount: String(MAX_INVOICE_AMOUNT_MSATS + 1) }
      }),
      createParamsPromise({ username: 'proxy' })
    )
    const body: any = await res.json()

    expect(res.status).toBe(400)
    expect(body.error.message).toBe('Amount is outside the allowed range')
    expect(createProxyPayRequestMock).not.toHaveBeenCalled()
  })

  it('persists invoice to DB with LUD16_PAYMENT purpose', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    await Lud16CbGet(req, createParamsPromise({ username: 'alice' }))

    expect(prismaMock.invoice.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bolt11: 'lnbc100n1test',
          paymentHash: 'a'.repeat(64),
          amountSats: 10,
          purpose: 'LUD16_PAYMENT',
          status: 'PENDING',
          userId: 'user-1',
          metadata: { username: 'alice' }
        })
      })
    )
  })

  describe('wallet-returned invoice is never trusted', () => {
    const ALICE = {
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    }
    const uniqueViolation = Object.assign(new Error('Unique constraint'), {
      code: 'P2002'
    })

    async function callAlice() {
      const req = createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '10000' }
      })
      return Lud16CbGet(req, createParamsPromise({ username: 'alice' }))
    }

    it('503s when the bolt11 amount differs from the requested amount', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      const mint = makeInvoiceMock.getMockImplementation()!
      makeInvoiceMock.mockImplementationOnce(async args => {
        const made = await mint(args)
        minted.amountMsats = 999_000
        return made
      })

      const res = await callAlice()

      expect(res.status).toBe(503)
      expect(prismaMock.invoice.create).not.toHaveBeenCalled()
    })

    it('503s when the wallet returns a bolt11 that does not decode', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      const { recoverInvoiceNodeKey } = await import('@/lib/invoice-signature')
      vi.mocked(recoverInvoiceNodeKey).mockImplementationOnce(() => {
        throw new Error('Invalid checksum')
      })

      const res = await callAlice()

      expect(res.status).toBe(503)
      expect(prismaMock.invoice.create).not.toHaveBeenCalled()
    })

    it('503s when a duplicate hash vanishes before it can be checked', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      vi.mocked(prismaMock.invoice.create).mockRejectedValueOnce(
        uniqueViolation
      )
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValueOnce(null)

      const res = await callAlice()

      expect(res.status).toBe(503)
      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
    })

    it('503s when the matching invoice changed state before the refresh', async () => {
      // The conditional refresh re-checks owner, wallet and PENDING; a row
      // that was settled (or repointed) in between updates nothing.
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      vi.mocked(prismaMock.invoice.create).mockRejectedValueOnce(
        uniqueViolation
      )
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValueOnce({
        id: 'invoice-1',
        paymentHash: 'a'.repeat(64),
        purpose: 'LUD16_PAYMENT',
        status: 'PENDING',
        userId: 'user-1',
        remoteWalletId: DEFAULT_WALLET.id
      } as any)
      vi.mocked(prismaMock.invoice.updateMany).mockResolvedValueOnce({
        count: 0
      } as any)

      const res = await callAlice()

      expect(res.status).toBe(503)
    })

    it('rethrows a non-unique database error instead of swallowing it', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      vi.mocked(prismaMock.invoice.create).mockRejectedValueOnce(
        new Error('connection reset')
      )

      const res = await callAlice()

      expect(res.status).toBe(500)
      expect(prismaMock.invoice.findUnique).not.toHaveBeenCalled()
    })

    it('503s when the wallet-reported hash disagrees with the bolt11', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      makeInvoiceMock.mockImplementationOnce(async (args: any) => {
        minted.amountMsats = args.amount
        return {
          invoice: 'lnbc100n1test',
          payment_hash: 'b'.repeat(64),
          amount: args.amount,
          expires_at: 1_700_000_600
        }
      })

      const res = await callAlice()

      expect(res.status).toBe(503)
      expect(prismaMock.invoice.create).not.toHaveBeenCalled()
    })

    it("refuses a payment hash already recorded for another user's invoice", async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      vi.mocked(prismaMock.invoice.create).mockRejectedValueOnce(
        uniqueViolation
      )
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValueOnce({
        id: 'victim-invoice',
        paymentHash: 'a'.repeat(64),
        purpose: 'LUD16_PAYMENT',
        status: 'PENDING',
        userId: 'victim',
        remoteWalletId: 'victim-wallet'
      } as any)

      const res = await callAlice()

      expect(res.status).toBe(503)
      // The victim's row — owner, wallet, bolt11 — is left untouched.
      expect(prismaMock.invoice.update).not.toHaveBeenCalled()
      expect(prismaMock.invoice.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.invoice.upsert).not.toHaveBeenCalled()
    })

    it('refreshes a re-issued invoice from the same owner and wallet', async () => {
      vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(
        ALICE as any
      )
      const existing = {
        id: 'invoice-1',
        paymentHash: 'a'.repeat(64),
        purpose: 'LUD16_PAYMENT',
        status: 'PENDING',
        userId: 'user-1',
        remoteWalletId: DEFAULT_WALLET.id
      }
      vi.mocked(prismaMock.invoice.create).mockRejectedValueOnce(
        uniqueViolation
      )
      vi.mocked(prismaMock.invoice.findUnique).mockResolvedValueOnce(
        existing as any
      )
      vi.mocked(prismaMock.invoice.updateMany).mockResolvedValueOnce({
        count: 1
      } as any)
      vi.mocked(prismaMock.invoice.findUniqueOrThrow).mockResolvedValueOnce(
        existing as any
      )

      const res = await callAlice()

      expect(res.status).toBe(200)
      expect(prismaMock.invoice.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'invoice-1',
            status: 'PENDING',
            userId: 'user-1',
            remoteWalletId: DEFAULT_WALLET.id
          }
        })
      )
    })
  })

  it('returns 404 for nonexistent username', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)

    const req = createNextRequest('/api/lud16/nonexistent/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'nonexistent' })
    )

    expect(res.status).toBe(404)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('rejects missing amount parameter', async () => {
    const req = createNextRequest('/api/lud16/alice/cb')
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(400)
  })

  it('returns 404 when user has no NWC', async () => {
    mockPrimaryAddressWallet(null)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(404)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  // ─── LUD-12 (comment) ─────────────────────────────────────────────────

  it('includes LUD-12 comment in invoice description and metadata', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000', comment: 'Thanks for the coffee!' }
    })
    await Lud16CbGet(req, createParamsPromise({ username: 'alice' }))

    // Description passed to NWC includes the comment
    expect(makeInvoiceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'Payment to @alice: Thanks for the coffee!'
      })
    )

    // Metadata persisted with comment
    expect(prismaMock.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          description: 'Payment to @alice: Thanks for the coffee!',
          metadata: { username: 'alice', comment: 'Thanks for the coffee!' }
        })
      })
    )
  })

  it('rejects comment longer than 200 chars', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000', comment: 'x'.repeat(201) }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(400)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('omits comment from description when not provided', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      nwcConnection: null,
      remoteWallet: DEFAULT_WALLET,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    await Lud16CbGet(req, createParamsPromise({ username: 'alice' }))

    expect(makeInvoiceMock).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Payment to @alice' })
    )
    expect(prismaMock.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: { username: 'alice' }
        })
      })
    )
  })

  it('returns 404 for CUSTOM_NWC with no bound wallet (no legacy fallback)', async () => {
    // RemoteWallet is the only source now: a CUSTOM_NWC address with no
    // bound RemoteWallet is unconfigured — it must NOT fall back to any
    // user-level connection.
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: null,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(404)
    expect(nwcCtorMock).not.toHaveBeenCalled()
  })

  it('routes through the bound RemoteWallet for CUSTOM_NWC (preferred over legacy)', async () => {
    // The core of #234: an explicitly bound RemoteWallet wins over the
    // legacy nwcConnection on the same address.
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: {
        id: 'wallet-bound',
        type: 'NWC',
        config: { connectionString: BOUND_NWC_URI, mode: 'SEND_RECEIVE' },
        status: 'ACTIVE'
      },
      nwcConnection: {
        connectionString: 'nostr+walletconnect://legacy-must-not-be-used'
      },
      user: {
        id: 'user-1',
        nwc: null,
        remoteWallets: [],
        nwcConnections: []
      }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(200)
    expect(nwcCtorMock).toHaveBeenCalledWith({
      nostrWalletConnectUrl: BOUND_NWC_URI
    })
  })

  it('routes through the wallet the address is bound to', async () => {
    mockPrimaryAddressWallet({
      id: 'wallet-default',
      type: 'NWC',
      config: { connectionString: DEFAULT_NWC_URI, mode: 'RECEIVE' },
      status: 'ACTIVE'
    } as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: {
        id: 'wallet-default',
        type: 'NWC',
        config: { connectionString: DEFAULT_NWC_URI, mode: 'RECEIVE' },
        status: 'ACTIVE'
      },
      nwcConnection: null,
      user: {
        id: 'user-1',
        nwc: 'nostr+walletconnect://legacy-must-not-be-used',
        remoteWallets: [
          {
            type: 'NWC',
            config: { connectionString: DEFAULT_NWC_URI, mode: 'RECEIVE' },
            status: 'ACTIVE'
          }
        ],
        nwcConnections: []
      }
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(200)
    expect(nwcCtorMock).toHaveBeenCalledWith({
      nostrWalletConnectUrl: DEFAULT_NWC_URI
    })
  })

  it('returns 503 when the wallet driver fails to mint', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Wallet is currently unavailable')
    // The wallet's relay lookups count for the address's user.
    expect(noteRelayOwnerMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ userId: 'user-1' })
    )
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('returns 503 when the bound wallet vault config cannot be decrypted', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: {
        ...DEFAULT_WALLET,
        config: {
          connectionString: 'lwrw1:not-a-valid-envelope',
          mode: 'SEND_RECEIVE'
        }
      },
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Wallet is currently unavailable')
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice' }),
      'LUD16 wallet route resolution failed'
    )
    expect(makeInvoiceMock).not.toHaveBeenCalled()
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('does not map non-driver route errors to a 503', async () => {
    resolveWalletRouteHarness.mock.mockImplementation(() => {
      throw new Error('unexpected routing failure')
    })
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Internal server error')
    expect(makeInvoiceMock).not.toHaveBeenCalled()
  })

  it('returns 404 for IDLE addresses on the callback', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'IDLE',
      redirect: null,
      nwcConnection: null,
      remoteWallet: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(404)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  // ─── LNCurl self-heal ─────────────────────────────────────────────────
  // LNCurl wallets are ephemeral/custodial; when one dies and
  // `lncurl_auto_recreate` is on, the cb route re-provisions a fresh LNCurl
  // wallet (revoking the dead one) and retries the mint once.

  /** A DEFAULT_NWC default wallet that LNCurl provisioned (id + provider tag). */
  const LNCURL_DEFAULT_WALLET = {
    id: 'wallet-dead',
    type: 'NWC' as const,
    config: {
      connectionString: DEAD_LNCURL_NWC_URI,
      mode: 'SEND_RECEIVE',
      provider: 'lncurl'
    },
    status: 'ACTIVE' as const
  }

  it('does not replace an LNCurl wallet whose relays this server refuses', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    // Refused by the count, before any lookup.
    const refused = {
      ...LNCURL_DEFAULT_WALLET,
      config: {
        ...LNCURL_DEFAULT_WALLET.config,
        connectionString: `${DEAD_LNCURL_NWC_URI}${Array.from(
          { length: 6 },
          (_, i) => `&relay=wss%3A%2F%2Fr${i}.relay.test`
        ).join('')}`
      }
    }
    mockPrimaryAddressWallet(refused as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: refused,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [refused] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    vi.unstubAllEnvs()

    expect(res.status).toBe(503)
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
    expect(makeInvoiceMock).not.toHaveBeenCalled()
  })

  it('replaces an LNCurl wallet whose relay name no longer resolves', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    vi.spyOn(Resolver.prototype, 'resolve4').mockImplementation((async (
      host: string
    ) => {
      if (host.startsWith('dead-')) throw new Error('ENOTFOUND')
      return ['93.184.216.34']
    }) as never)
    vi.spyOn(Resolver.prototype, 'resolve6').mockRejectedValue(new Error('x'))
    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    vi.unstubAllEnvs()
    vi.restoreAllMocks()

    expect(res.status).toBe(200)
    expect(createLncurlRemoteWallet).toHaveBeenCalledOnce()
  })

  it('self-heals an LNCurl wallet: re-provisions, retries, returns 200 with bolt11', async () => {
    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    // The replacement wallet the route mints through on retry.
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)

    // First mint (dead wallet) fails, retry (fresh wallet) succeeds.
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.pr).toBe('lnbc100n1test')
    expect(createLncurlRemoteWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        previousWalletId: 'wallet-dead',
        revokePrevious: true,
        serverUrl: 'https://my.lncurl.example'
      })
    )
    // Two mint attempts: the dead wallet, then the fresh replacement.
    expect(makeInvoiceMock).toHaveBeenCalledTimes(2)
  })

  it('does not replace an LNCurl wallet that still answers get_balance → 503', async () => {
    vi.mocked(readWalletBalance).mockResolvedValue(0)

    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    // The replacement wallet the route mints through on retry.
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)

    // First mint (dead wallet) fails, retry (fresh wallet) succeeds.
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    await assertResponse(res, 503)
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('does not replace an LNCurl wallet that may hold funds → 503', async () => {
    vi.mocked(holdsProtectedBalance).mockResolvedValue(true)

    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    // The replacement wallet the route mints through on retry.
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)

    // First mint (dead wallet) fails, retry (fresh wallet) succeeds.
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/alice/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'alice' })
    )
    await assertResponse(res, 503)
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('provisions a fresh LNCurl wallet on the invoice request for an address that never had one → 200', async () => {
    mockPrimaryAddressWallet(null)
    // pelo's case: DEFAULT_NWC, zero wallets. With LNCurl + auto-recreate on,
    // /cb mints a wallet now and invoices through it (no prior wallet to revoke).
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'pelo',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: null,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)

    const req = createNextRequest('/api/lud16/pelo/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(req, createParamsPromise({ username: 'pelo' }))
    const body: any = await assertResponse(res, 200)

    expect(body.pr).toBe('lnbc100n1test')
    // Fresh create: no previous wallet to revoke; minted through exactly once.
    expect(createLncurlRemoteWallet).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', revokePrevious: false })
    )
    expect(makeInvoiceMock).toHaveBeenCalledTimes(1)
    expect(prismaMock.invoice.create).toHaveBeenCalled()
  })

  it('reads the primary wallet only when an unbound LNCurl mint fails', async () => {
    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'pelo',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1' }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/pelo/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'pelo' })
    )
    await assertResponse(res, 200)

    // The address has no bound wallet, so the dead one is the primary's.
    expect(prismaMock.lightningAddress.findFirst).toHaveBeenCalledTimes(1)
    expect(createLncurlRemoteWallet).toHaveBeenLastCalledWith(
      expect.objectContaining({
        previousWalletId: LNCURL_DEFAULT_WALLET.id,
        revokePrevious: true
      })
    )
  })

  it('does not self-heal an unbound LNCurl mint when no primary wallet is found → 503', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'pelo',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1' }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true'
    })
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)
    // The unbound address first gets a fresh LNCurl wallet, whose mint fails.
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))
    // The failure path's primary-wallet read comes back empty.
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)

    const res = await Lud16CbGet(
      createNextRequest('/api/lud16/pelo/cb', {
        searchParams: { amount: '10000' }
      }),
      createParamsPromise({ username: 'pelo' })
    )

    expect(res.status).toBe(503)
    // Only the initial provisioning; no dead wallet to replace.
    expect(createLncurlRemoteWallet).toHaveBeenCalledTimes(1)
    expect(createLncurlRemoteWallet).toHaveBeenCalledWith(
      expect.objectContaining({ revokePrevious: false })
    )
    expect(prismaMock.lightningAddress.findFirst).toHaveBeenCalled()
  })

  it('does NOT self-heal when lncurl_auto_recreate is off → 503', async () => {
    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'false'
    })
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('does NOT self-heal a non-LNCurl wallet → 503 (unchanged behaviour)', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      // No provider tag → a normal NWC wallet, never auto-recreated.
      remoteWallet: DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true'
    })
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('returns 503 when LNCurl re-provisioning itself fails during recovery', async () => {
    mockPrimaryAddressWallet(LNCURL_DEFAULT_WALLET as any)
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWallet: LNCURL_DEFAULT_WALLET,
      nwcConnection: null,
      user: { id: 'user-1', remoteWallets: [LNCURL_DEFAULT_WALLET] }
    } as any)
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_auto_recreate: 'true'
    })
    makeInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))
    vi.mocked(createLncurlRemoteWallet).mockRejectedValue(
      new Error('LNCurl unreachable')
    )

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('replaces an archived courtesy wallet before minting the payer invoice', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      isPrimary: true,
      mode: 'IDLE',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1', pubkey: 'ab'.repeat(32) }
    } as any)
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      mode: 'IDLE',
      remoteWallet: null
    } as any)
    vi.mocked(prismaMock.remoteWallet.findFirst).mockImplementation(
      (async (args: { where?: { status?: string } }) => {
        if (args?.where?.status === 'DEAD') {
          return {
            id: 'wallet-dead',
            status: 'DEAD',
            config: { provider: 'lncurl' }
          }
        }
        return null
      }) as never
    )
    vi.mocked(getSettings).mockResolvedValue({
      domain: 'test.com',
      endpoint: 'https://app.test.com',
      lncurl_enabled: 'true',
      lncurl_auto_recreate: 'true',
      lncurl_server_url: 'https://my.lncurl.example'
    })
    vi.mocked(reviveDeadCourtesyWallet).mockResolvedValue({
      id: 'wallet-fresh',
      type: 'NWC',
      config: {
        connectionString: FRESH_LNCURL_NWC_URI,
        mode: 'SEND_RECEIVE',
        provider: 'lncurl'
      },
      status: 'ACTIVE'
    } as any)
    vi.mocked(prismaMock.invoice.create).mockResolvedValue({
      id: 'invoice-1',
      paymentHash: 'a'.repeat(64)
    } as any)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )
    const body: any = await assertResponse(res, 200)

    expect(body.pr).toBe('lnbc100n1test')
    expect(reviveDeadCourtesyWallet).toHaveBeenCalledWith('user-1')
    expect(makeInvoiceMock).toHaveBeenCalledTimes(1)
  })

  it('returns 503 when courtesy replacement fails on the invoice request', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      isPrimary: true,
      mode: 'IDLE',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1' }
    } as any)
    vi.mocked(reviveDeadCourtesyWallet).mockRejectedValue(
      new Error('LNCurl unreachable')
    )

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(503)
    expect(prismaMock.invoice.create).not.toHaveBeenCalled()
  })

  it('returns 404 when an IDLE primary cannot be replaced', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      username: 'alice',
      isPrimary: true,
      mode: 'IDLE',
      redirect: null,
      remoteWallet: null,
      user: { id: 'user-1' }
    } as any)
    vi.mocked(reviveDeadCourtesyWallet).mockResolvedValue(null)

    const req = createNextRequest('/api/lud16/alice/cb', {
      searchParams: { amount: '10000' }
    })
    const res = await Lud16CbGet(
      req,
      createParamsPromise({ username: 'alice' })
    )

    expect(res.status).toBe(404)
    expect(makeInvoiceMock).not.toHaveBeenCalled()
  })
})
