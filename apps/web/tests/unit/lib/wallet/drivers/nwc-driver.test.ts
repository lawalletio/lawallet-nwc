import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Stub for the `NWCClient` constructor exported by `@getalby/sdk`. We mock
 * the whole module so tests never hit a real Nostr relay — the driver only
 * needs `getBalance()` and `payInvoice()` to exist with the SDK's response
 * shape.
 */
const getBalanceMock = vi.fn()
const payInvoiceMock = vi.fn()
const makeInvoiceMock = vi.fn()
const lookupInvoiceMock = vi.fn()
const closeMock = vi.fn()
const nwcCtor = vi.fn()

vi.mock('@getalby/sdk', () => {
  class FakeNWCClient {
    constructor(opts: { nostrWalletConnectUrl: string }) {
      nwcCtor(opts)
    }
    getBalance = getBalanceMock
    payInvoice = payInvoiceMock
    makeInvoice = makeInvoiceMock
    lookupInvoice = lookupInvoiceMock
    close = closeMock
  }
  class Nip47WalletError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  }
  return { NWCClient: FakeNWCClient, Nip47WalletError }
})

/**
 * Controllable stand-in for the listener bridge. Default `enabled: false`
 * preserves the direct-path behavior every pre-existing test asserts.
 */
const bridge = vi.hoisted(() => ({
  enabled: false,
  request: vi.fn()
}))

vi.mock('@/lib/wallet/drivers/listener-transport', () => {
  class ListenerUnavailableError extends Error {
    constructor(
      message: string,
      readonly options?: { code?: string }
    ) {
      super(message)
    }
    get code() {
      return this.options?.code
    }
  }
  return {
    ListenerUnavailableError,
    resolveListenerBridge: async () => ({ enabled: bridge.enabled }),
    // Drop the resolved-config first arg so existing assertions keep seeing
    // just the request input.
    listenerNwcRequest: (_bridge: unknown, ...args: unknown[]) =>
      bridge.request(...args)
  }
})

// Import AFTER the mock so the driver's cache module picks up the stub.
import { Nip47WalletError } from '@getalby/sdk'
import {
  DriverRemoteError,
  PaymentOutcomeUnknownError,
  PaymentRejectedError
} from '@/lib/wallet/drivers/errors'
import {
  lookupDirectNwcPayment,
  nwcDriver,
  reconcileDirectNwcPayment
} from '@/lib/wallet/drivers/nwc-driver'
import {
  closeAllServerNwcClients,
  closeServerNwcClient,
  getServerNwcClient
} from '@/lib/wallet/drivers/nwc-client-cache'

const VALID_URI = `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Fr.example&secret=${'b'.repeat(64)}`

/**
 * Parsed-shape config the driver methods see in production — the registry
 * runs the schema before handing it over, which fills the `mode` default.
 * Tests call methods directly so we mirror that shape explicitly.
 */
const CONFIG = { connectionString: VALID_URI, mode: 'RECEIVE' as const }

describe('nwcDriver', () => {
  beforeEach(() => {
    // Evict any clients cached by the previous test BEFORE resetting the
    // mocks — `closeAllServerNwcClients` calls `close()` on each cached
    // client, and we don't want those teardown calls counted against the
    // current test's `closeMock` assertions.
    closeAllServerNwcClients()
    getBalanceMock.mockReset()
    payInvoiceMock.mockReset()
    makeInvoiceMock.mockReset()
    lookupInvoiceMock.mockReset()
    closeMock.mockReset()
    nwcCtor.mockReset()
    bridge.enabled = false
    bridge.request.mockReset()
  })

  it('declares type "NWC"', () => {
    expect(nwcDriver.type).toBe('NWC')
  })

  describe('configSchema', () => {
    it('accepts a well-formed connection string', () => {
      expect(nwcDriver.configSchema.safeParse(CONFIG).success).toBe(true)
    })

    it('also accepts the alternate "nostrwalletconnect://" scheme', () => {
      const alt = VALID_URI.replace(
        'nostr+walletconnect://',
        'nostrwalletconnect://'
      )
      expect(
        nwcDriver.configSchema.safeParse({ connectionString: alt }).success
      ).toBe(true)
    })

    it.each([
      `nostr+walletconnect://${'a'.repeat(64)}?secret=${'b'.repeat(64)}`,
      `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Fr.example`,
      `nostr+walletconnect://not-a-pubkey?relay=wss%3A%2F%2Fr.example&secret=${'b'.repeat(64)}`,
      `nostr+walletconnect://${'a'.repeat(64)}?relay=https%3A%2F%2Fr.example&secret=${'b'.repeat(64)}`
    ])(
      'rejects incomplete or malformed NWC credentials: %s',
      connectionString => {
        expect(
          nwcDriver.configSchema.safeParse({ connectionString }).success
        ).toBe(false)
      }
    )

    it('rejects non-NWC URIs', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: 'https://example.com'
      })
      expect(r.success).toBe(false)
    })

    it('rejects a valid-shaped credential URL with the wrong scheme', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI.replace(
          'nostr+walletconnect://',
          'https://'
        )
      })
      expect(r.success).toBe(false)
    })

    it('rejects empty connection string', () => {
      const r = nwcDriver.configSchema.safeParse({ connectionString: '' })
      expect(r.success).toBe(false)
    })

    it('rejects extra keys (strict)', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        extra: 'nope'
      })
      expect(r.success).toBe(false)
    })

    it('defaults mode to RECEIVE when omitted (back-compat with pre-#231 payloads)', () => {
      const r = nwcDriver.configSchema.parse({ connectionString: VALID_URI })
      expect(r.mode).toBe('RECEIVE')
    })

    it('accepts mode=SEND_RECEIVE', () => {
      const r = nwcDriver.configSchema.parse({
        connectionString: VALID_URI,
        mode: 'SEND_RECEIVE'
      })
      expect(r.mode).toBe('SEND_RECEIVE')
    })

    it('rejects an unknown mode', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        mode: 'WRITE_ONLY'
      })
      expect(r.success).toBe(false)
    })

    // ── LNCurl provenance fields ──────────────────────────────────────────
    // LNCurl-minted wallets tag themselves so the LUD-16 + signup flows can
    // re-provision a dead one. Both fields are optional → back-compat holds.

    it('accepts the LNCurl provider tag + server URL', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        provider: 'lncurl',
        lncurlServerUrl: 'https://lncurl.lol'
      })
      expect(r.success).toBe(true)
    })

    it('still parses a config WITHOUT the LNCurl fields (back-compat)', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI
      })
      expect(r.success).toBe(true)
    })

    it('rejects a non-URL lncurlServerUrl', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        lncurlServerUrl: 'not a url'
      })
      expect(r.success).toBe(false)
    })

    it('rejects a provider other than "lncurl"', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        provider: 'someoneelse'
      })
      expect(r.success).toBe(false)
    })

    it('still rejects an unknown extra key with the LNCurl fields present (strict)', () => {
      const r = nwcDriver.configSchema.safeParse({
        connectionString: VALID_URI,
        provider: 'lncurl',
        bogus: 'nope'
      })
      expect(r.success).toBe(false)
    })
  })

  describe('getBalance', () => {
    it('translates the SDK msat response to sats', async () => {
      getBalanceMock.mockResolvedValueOnce({ balance: 12_345_000 })
      const res = await nwcDriver.getBalance(CONFIG)
      expect(res).toEqual({ balanceSats: 12_345 })
    })

    it('floors fractional-msat balances rather than rounding up', async () => {
      // 1234 msats → 1 sat (not 2, not 1.234)
      getBalanceMock.mockResolvedValueOnce({ balance: 1234 })
      const res = await nwcDriver.getBalance(CONFIG)
      expect(res.balanceSats).toBe(1)
    })

    it('handles a zero balance', async () => {
      getBalanceMock.mockResolvedValueOnce({ balance: 0 })
      expect(await nwcDriver.getBalance(CONFIG)).toEqual({ balanceSats: 0 })
    })

    it('passes the connection string through to the SDK constructor', async () => {
      getBalanceMock.mockResolvedValueOnce({ balance: 0 })
      await nwcDriver.getBalance(CONFIG)
      expect(nwcCtor).toHaveBeenCalledWith({ nostrWalletConnectUrl: VALID_URI })
    })

    it('wraps SDK errors in DriverRemoteError so callers get a uniform type', async () => {
      getBalanceMock.mockRejectedValueOnce(new Error('relay timeout'))
      await expect(nwcDriver.getBalance(CONFIG)).rejects.toBeInstanceOf(
        DriverRemoteError
      )
    })

    it('preserves the original SDK error as `cause`', async () => {
      const original = new Error('relay timeout')
      getBalanceMock.mockRejectedValueOnce(original)
      try {
        await nwcDriver.getBalance(CONFIG)
        throw new Error('should have thrown')
      } catch (err) {
        expect((err as DriverRemoteError).cause).toBe(original)
      }
    })
  })

  describe('payInvoice', () => {
    const BOLT11 = 'lnbc100u1pjxyzwzpp5...'

    it('returns preimage + fees, converting msat fees to sats', async () => {
      payInvoiceMock.mockResolvedValueOnce({
        preimage: 'cafebabe',
        fees_paid: 1_500
      })
      const res = await nwcDriver.payInvoice(CONFIG, { bolt11: BOLT11 })
      expect(res).toEqual({ preimage: 'cafebabe', feesPaidSats: 1 })
    })

    it('treats a missing fees_paid as zero', async () => {
      payInvoiceMock.mockResolvedValueOnce({ preimage: 'aa' })
      const res = await nwcDriver.payInvoice(CONFIG, { bolt11: BOLT11 })
      expect(res.feesPaidSats).toBe(0)
    })

    it('omits amount when the invoice already encodes one', async () => {
      payInvoiceMock.mockResolvedValueOnce({ preimage: 'aa', fees_paid: 0 })
      await nwcDriver.payInvoice(CONFIG, { bolt11: BOLT11 })
      expect(payInvoiceMock).toHaveBeenCalledWith({
        invoice: BOLT11,
        amount: undefined
      })
    })

    it('passes amount in msats for zero-amount invoices', async () => {
      payInvoiceMock.mockResolvedValueOnce({ preimage: 'aa', fees_paid: 0 })
      await nwcDriver.payInvoice(CONFIG, { bolt11: BOLT11, amountSats: 42 })
      expect(payInvoiceMock).toHaveBeenCalledWith({
        invoice: BOLT11,
        amount: 42_000
      })
    })

    it('wraps SDK errors in DriverRemoteError', async () => {
      payInvoiceMock.mockRejectedValueOnce(new Error('insufficient_balance'))
      await expect(
        nwcDriver.payInvoice(CONFIG, { bolt11: BOLT11 })
      ).rejects.toBeInstanceOf(DriverRemoteError)
    })

    it('classifies a wallet rejection by class, whatever the class is named', async () => {
      // A production bundle minifies class names, so the SDK's error class is
      // never literally called `Nip47WalletError` there.
      class Minified extends Nip47WalletError {}
      payInvoiceMock.mockRejectedValueOnce(
        new Minified('Insufficient balance', 'INSUFFICIENT_BALANCE')
      )
      const error = await nwcDriver
        .payInvoice(CONFIG, { bolt11: BOLT11 })
        .catch(err => err)
      expect(error).toBeInstanceOf(PaymentRejectedError)
      expect(error.code).toBe('INSUFFICIENT_BALANCE')
    })

    it('keeps the outcome unknown for an error that only shares the class name', async () => {
      const Impostor = class Nip47WalletError extends Error {}
      payInvoiceMock.mockRejectedValueOnce(new Impostor('relay closed'))
      const error = await nwcDriver
        .payInvoice(CONFIG, { bolt11: BOLT11 })
        .catch(err => err)
      expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
    })
  })

  describe('makeInvoice', () => {
    const MADE = {
      invoice: 'lnbc500n1pjmadeup',
      payment_hash: 'abc123',
      amount: 50_000, // msats
      description: 'coffee',
      expires_at: 1_700_000_000 // unix seconds
    }

    it('mints an invoice, normalising msats → sats and expiry s → ms', async () => {
      makeInvoiceMock.mockResolvedValueOnce(MADE)
      const res = await nwcDriver.makeInvoice(CONFIG, {
        amountSats: 50,
        description: 'coffee'
      })
      expect(res).toEqual({
        bolt11: 'lnbc500n1pjmadeup',
        paymentHash: 'abc123',
        amountSats: 50,
        description: 'coffee',
        expiresAt: 1_700_000_000_000
      })
    })

    it('sends the amount to the SDK in msats', async () => {
      makeInvoiceMock.mockResolvedValueOnce(MADE)
      await nwcDriver.makeInvoice(CONFIG, {
        amountSats: 50,
        description: 'coffee'
      })
      expect(makeInvoiceMock).toHaveBeenCalledWith({
        amount: 50_000,
        description: 'coffee'
      })
    })

    it('defaults description to empty string when omitted', async () => {
      makeInvoiceMock.mockResolvedValueOnce({ ...MADE, description: '' })
      await nwcDriver.makeInvoice(CONFIG, { amountSats: 50 })
      expect(makeInvoiceMock).toHaveBeenCalledWith({
        amount: 50_000,
        description: ''
      })
    })

    it('returns null expiresAt when the wallet omits expires_at', async () => {
      const { expires_at, ...noExpiry } = MADE
      makeInvoiceMock.mockResolvedValueOnce(noExpiry)
      const res = await nwcDriver.makeInvoice(CONFIG, { amountSats: 50 })
      expect(res.expiresAt).toBeNull()
    })

    it('rejects a non-positive amount without hitting the SDK', async () => {
      await expect(
        nwcDriver.makeInvoice(CONFIG, { amountSats: 0 })
      ).rejects.toBeInstanceOf(DriverRemoteError)
      expect(makeInvoiceMock).not.toHaveBeenCalled()
    })

    it('wraps SDK errors (e.g. unsupported make_invoice) in DriverRemoteError', async () => {
      makeInvoiceMock.mockRejectedValueOnce(new Error('method not supported'))
      await expect(
        nwcDriver.makeInvoice(CONFIG, { amountSats: 50 })
      ).rejects.toBeInstanceOf(DriverRemoteError)
    })
  })

  describe('lookupInvoice', () => {
    const HASH = 'd'.repeat(64)
    const SETTLED = {
      state: 'settled',
      preimage: 'e'.repeat(64),
      settled_at: 1_700_000_000 // unix seconds
    }

    it('reports settlement, normalising settled_at s → ms', async () => {
      lookupInvoiceMock.mockResolvedValueOnce(SETTLED)
      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({
        settled: true,
        preimage: 'e'.repeat(64),
        settledAt: 1_700_000_000_000
      })
      expect(lookupInvoiceMock).toHaveBeenCalledWith({ payment_hash: HASH })
    })

    it('reports pending without a preimage', async () => {
      lookupInvoiceMock.mockResolvedValueOnce({ state: 'pending' })
      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ settled: false, preimage: null, settledAt: null })
    })

    it('refuses to call a settled invoice settled without a preimage', async () => {
      // The preimage is the proof callers hand back over LUD-21 and copy into
      // a NIP-57 receipt — "settled" with nothing to verify is not settled.
      lookupInvoiceMock.mockResolvedValueOnce({
        state: 'settled',
        preimage: null,
        settled_at: 1_700_000_000
      })
      const res = await nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      expect(res.settled).toBe(false)
      expect(res.preimage).toBeNull()
    })

    it('rejects a malformed payment hash without hitting the SDK', async () => {
      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: 'nope' })
      ).rejects.toBeInstanceOf(DriverRemoteError)
      expect(lookupInvoiceMock).not.toHaveBeenCalled()
    })

    it('lowercases the payment hash before querying', async () => {
      lookupInvoiceMock.mockResolvedValueOnce(SETTLED)
      await nwcDriver.lookupInvoice!(CONFIG, {
        paymentHash: HASH.toUpperCase()
      })
      expect(lookupInvoiceMock).toHaveBeenCalledWith({ payment_hash: HASH })
    })

    it('wraps SDK errors in DriverRemoteError', async () => {
      lookupInvoiceMock.mockRejectedValueOnce(new Error('relay timeout'))
      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      ).rejects.toBeInstanceOf(DriverRemoteError)
    })

    it('prefers the listener bridge when enabled', async () => {
      bridge.enabled = true
      bridge.request.mockResolvedValueOnce(SETTLED)

      const res = await nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })

      expect(res.settled).toBe(true)
      expect(bridge.request).toHaveBeenCalledWith({
        connectionString: VALID_URI,
        method: 'lookup_invoice',
        params: { payment_hash: HASH }
      })
      // The bridge answered, so no direct relay connection was opened.
      expect(nwcCtor).not.toHaveBeenCalled()
      expect(lookupInvoiceMock).not.toHaveBeenCalled()
    })

    it('falls back to a direct connection when the bridge is unavailable', async () => {
      bridge.enabled = true
      const { ListenerUnavailableError } =
        await import('@/lib/wallet/drivers/listener-transport')
      bridge.request.mockRejectedValueOnce(
        new ListenerUnavailableError('listener down')
      )
      lookupInvoiceMock.mockResolvedValueOnce(SETTLED)

      const res = await nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })

      expect(res.settled).toBe(true)
      expect(lookupInvoiceMock).toHaveBeenCalledWith({ payment_hash: HASH })
    })

    it('does not fall back when the wallet itself rejected the lookup', async () => {
      // A wallet rejection is final — retrying it directly would just ask the
      // same wallet the same question over a slower path.
      bridge.enabled = true
      bridge.request.mockRejectedValueOnce(
        new DriverRemoteError('lookup_invoice not supported')
      )

      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      ).rejects.toBeInstanceOf(DriverRemoteError)
      expect(lookupInvoiceMock).not.toHaveBeenCalled()
    })

    it('surfaces a direct wallet rejection without re-wrapping it', async () => {
      // Settlement reads the message to tell a relay timeout from a wallet
      // refusal; a second wrapper would bury the reason one level deeper.
      lookupInvoiceMock.mockRejectedValueOnce(
        new DriverRemoteError('lookup_invoice not supported')
      )

      await expect(
        nwcDriver.lookupInvoice!(CONFIG, { paymentHash: HASH })
      ).rejects.toThrow('lookup_invoice not supported')
    })
  })

  describe('listener bridge', () => {
    it('keeps unidentified payments direct even when the legacy bridge is enabled', async () => {
      bridge.enabled = true
      payInvoiceMock.mockResolvedValueOnce({
        preimage: 'cafebabe',
        fees_paid: 1_500
      })

      const res = await nwcDriver.payInvoice(CONFIG, { bolt11: 'lnbc1' })

      expect(res).toEqual({ preimage: 'cafebabe', feesPaidSats: 1 })
      expect(bridge.request).not.toHaveBeenCalled()
      expect(nwcCtor).toHaveBeenCalledTimes(1)
      expect(payInvoiceMock).toHaveBeenCalledTimes(1)
    })

    it('routes getBalance and makeInvoice through the bridge too', async () => {
      bridge.enabled = true
      bridge.request.mockResolvedValueOnce({ balance: 12_345_000 })
      expect(await nwcDriver.getBalance(CONFIG)).toEqual({
        balanceSats: 12_345
      })

      bridge.request.mockResolvedValueOnce({
        invoice: 'lnbc500n1pjmadeup',
        payment_hash: 'abc123',
        amount: 50_000,
        description: 'coffee',
        expires_at: 1_700_000_000
      })
      const made = await nwcDriver.makeInvoice(CONFIG, {
        amountSats: 50,
        description: 'coffee'
      })
      expect(made.bolt11).toBe('lnbc500n1pjmadeup')
      expect(made.expiresAt).toBe(1_700_000_000_000)
      expect(nwcCtor).not.toHaveBeenCalled()
    })

    it('does not consult an unavailable legacy bridge for unidentified payments', async () => {
      bridge.enabled = true
      payInvoiceMock.mockResolvedValueOnce({
        preimage: 'cafebabe',
        fees_paid: 1_500
      })

      const res = await nwcDriver.payInvoice(CONFIG, { bolt11: 'lnbc1' })

      expect(res).toEqual({ preimage: 'cafebabe', feesPaidSats: 1 })
      expect(bridge.request).not.toHaveBeenCalled()
      expect(payInvoiceMock).toHaveBeenCalledWith({
        invoice: 'lnbc1',
        amount: undefined
      })
      expect(nwcCtor).toHaveBeenCalledTimes(1)
    })

    it('does not retry getBalance over direct NWC when the wallet timed out on the listener', async () => {
      bridge.enabled = true
      const { ListenerUnavailableError } =
        await import('@/lib/wallet/drivers/listener-transport')
      bridge.request.mockRejectedValueOnce(
        new ListenerUnavailableError('timeout', { code: 'timeout' })
      )

      await expect(nwcDriver.getBalance(CONFIG)).rejects.toBeInstanceOf(
        DriverRemoteError
      )
      expect(nwcCtor).not.toHaveBeenCalled()
    })

    it.each([
      ['makeInvoice', () => nwcDriver.makeInvoice(CONFIG, { amountSats: 21 })],
      [
        'lookupInvoice',
        () => nwcDriver.lookupInvoice!(CONFIG, { paymentHash: 'a'.repeat(64) })
      ]
    ])(
      'does not retry %s over direct NWC when the wallet timed out on the listener',
      async (_name, call) => {
        bridge.enabled = true
        const { ListenerUnavailableError } =
          await import('@/lib/wallet/drivers/listener-transport')
        bridge.request.mockRejectedValueOnce(
          new ListenerUnavailableError('timeout', { code: 'timeout' })
        )

        await expect(call()).rejects.toBeInstanceOf(DriverRemoteError)
        expect(nwcCtor).not.toHaveBeenCalled()
      }
    )

    it('falls back to direct NWC for getBalance when the listener is unreachable', async () => {
      bridge.enabled = true
      const { ListenerUnavailableError } =
        await import('@/lib/wallet/drivers/listener-transport')
      bridge.request.mockRejectedValueOnce(
        new ListenerUnavailableError('listener down')
      )
      getBalanceMock.mockResolvedValueOnce({ balance: 2_000 })

      expect(await nwcDriver.getBalance(CONFIG)).toEqual({ balanceSats: 2 })
      expect(nwcCtor).toHaveBeenCalledTimes(1)
    })

    it('never touches the bridge when disabled', async () => {
      getBalanceMock.mockResolvedValueOnce({ balance: 0 })
      await nwcDriver.getBalance(CONFIG)
      expect(bridge.request).not.toHaveBeenCalled()
    })
  })

  describe('client cache', () => {
    it('single-flights concurrent construction for the same URI', async () => {
      const [first, second] = await Promise.all([
        getServerNwcClient(VALID_URI),
        getServerNwcClient(VALID_URI)
      ])
      expect(first).toBe(second)
      expect(nwcCtor).toHaveBeenCalledTimes(1)
    })

    it('reuses the same NWCClient across calls for the same URI', async () => {
      getBalanceMock.mockResolvedValue({ balance: 0 })
      await nwcDriver.getBalance(CONFIG)
      await nwcDriver.getBalance(CONFIG)
      expect(nwcCtor).toHaveBeenCalledTimes(1)
    })

    it('builds a fresh client for a different URI', async () => {
      getBalanceMock.mockResolvedValue({ balance: 0 })
      await nwcDriver.getBalance(CONFIG)
      await nwcDriver.getBalance({
        ...CONFIG,
        connectionString: VALID_URI + '&other=1'
      })
      expect(nwcCtor).toHaveBeenCalledTimes(2)
    })

    it('closeServerNwcClient evicts a cached client so the next call rebuilds', async () => {
      getBalanceMock.mockResolvedValue({ balance: 0 })
      await getServerNwcClient(VALID_URI)
      expect(nwcCtor).toHaveBeenCalledTimes(1)

      closeServerNwcClient(VALID_URI)
      expect(closeMock).toHaveBeenCalledTimes(1)

      // Cache was evicted → a fresh client is constructed.
      await getServerNwcClient(VALID_URI)
      expect(nwcCtor).toHaveBeenCalledTimes(2)
    })

    it('closeServerNwcClient is a no-op for an uncached URI', () => {
      expect(() =>
        closeServerNwcClient('nostr+walletconnect://never-opened')
      ).not.toThrow()
      expect(closeMock).not.toHaveBeenCalled()
    })

    it('closeServerNwcClient swallows a throwing close() and still evicts', async () => {
      await getServerNwcClient(VALID_URI)
      closeMock.mockImplementationOnce(() => {
        throw new Error('socket already gone')
      })
      expect(() => closeServerNwcClient(VALID_URI)).not.toThrow()
      // Despite the throw, the entry is evicted → next call rebuilds.
      await getServerNwcClient(VALID_URI)
      expect(nwcCtor).toHaveBeenCalledTimes(2)
    })

    it('closeAllServerNwcClients swallows a throwing close()', async () => {
      await getServerNwcClient(VALID_URI)
      closeMock.mockImplementationOnce(() => {
        throw new Error('socket already gone')
      })
      // Must not propagate — best-effort teardown.
      expect(() => closeAllServerNwcClients()).not.toThrow()
    })
  })

  describe('lookupDirectNwcPayment', () => {
    it.each([
      [{ state: 'pending' }, 'recorded'],
      [{ state: 'expired' }, 'recorded'],
      [{ state: 'settled' }, 'recorded'],
      [{ state: 'settled', preimage: 'b2'.repeat(32) }, 'recorded'],
      [{ state: 'failed' }, 'rejected'],
      [{ state: 'pending', type: 'incoming' }, null]
    ])('reads %o as %s', async (tx, expected) => {
      lookupInvoiceMock.mockResolvedValue(tx)
      const hash = 'c3'.repeat(32)
      expect(await lookupDirectNwcPayment(CONFIG.connectionString, hash)).toBe(
        expected
      )
      // Its older sibling has no word for "there is a record".
      expect(
        await reconcileDirectNwcPayment(CONFIG.connectionString, hash)
      ).toBe(expected === 'recorded' ? null : expected)
    })

    it('reads an error as no answer', async () => {
      lookupInvoiceMock.mockRejectedValueOnce(new Error('NOT_FOUND'))
      expect(
        await lookupDirectNwcPayment(CONFIG.connectionString, 'c3'.repeat(32))
      ).toBeNull()
    })
  })

  describe('lookupPayment (withdraw-link reconcile)', () => {
    const PREIMAGE = 'a1'.repeat(32)
    const HASH = createHash('sha256')
      .update(Buffer.from(PREIMAGE, 'hex'))
      .digest('hex')

    it('reports a settled payment only with a preimage that proves the hash', async () => {
      lookupInvoiceMock.mockResolvedValueOnce({
        state: 'settled',
        preimage: PREIMAGE,
        fees_paid: 3_000
      })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({
        state: 'settled',
        preimage: PREIMAGE,
        feesPaidSats: 3
      })

      lookupInvoiceMock.mockResolvedValueOnce({
        state: 'settled',
        preimage: 'b2'.repeat(32)
      })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'pending' })
    })

    it('reports the state the wallet gives, and unknown when it gives none', async () => {
      lookupInvoiceMock.mockResolvedValueOnce({ state: 'failed' })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'failed' })

      lookupInvoiceMock.mockResolvedValueOnce({ state: 'pending' })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'pending' })

      // An incoming row is the invoice this wallet issued, not our payment.
      for (const state of ['failed', 'settled']) {
        lookupInvoiceMock.mockResolvedValueOnce({
          type: 'incoming',
          state,
          preimage: PREIMAGE
        })
        await expect(
          nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
        ).resolves.toEqual({ state: 'unknown' })
      }

      // Expired describes the invoice, not the payment.
      lookupInvoiceMock.mockResolvedValueOnce({ state: 'expired' })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'expired' })

      lookupInvoiceMock.mockResolvedValueOnce({ state: 'something new' })
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'unknown' })

      // A relay error is never read as a failure: it could still settle.
      lookupInvoiceMock.mockRejectedValueOnce(new Error('relay down'))
      await expect(
        nwcDriver.lookupPayment!(CONFIG, { paymentHash: HASH })
      ).resolves.toEqual({ state: 'unknown' })
    })
  })
})
