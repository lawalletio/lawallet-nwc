import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/logger', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { logger: log, createLogger: () => log }
})

import {
  closeServerNwcClient,
  getServerNwcClient
} from '@/lib/wallet/drivers/nwc-client-cache'
import { nwcDriver } from '@/lib/wallet/drivers/nwc-driver'
import {
  PaymentOutcomeUnknownError,
  PaymentRejectedError
} from '@/lib/wallet/drivers/errors'
import { preFlightRejectionCode } from '@/lib/wallet/payment-outcome'

// Runs on the real SDK: whether a failed payment may be retried rests on which
// error class it throws before and after it publishes the request.
const connectionString = `nostr+walletconnect://${'a'.repeat(64)}?relay=ws%3A%2F%2F127.0.0.1%3A1&secret=${'b'.repeat(64)}`

const payError = () =>
  nwcDriver
    .payInvoice(
      { connectionString, mode: 'SEND_RECEIVE' },
      { bolt11: 'lnbc1invoice' }
    )
    .then(
      () => null,
      (error: unknown) => error
    )

/** A relay that connects; `publish` decides what becomes of the request. */
async function connectedRelay(
  publish: () => Promise<string>,
  publishTimeout = 5_000
) {
  const client = (await getServerNwcClient(connectionString)) as unknown as {
    _encryptionType: string
    encrypt: () => Promise<string>
    pool: Record<string, unknown>
  }
  const published = vi.fn(() => [publish()])
  client._encryptionType = 'nip44_v2'
  // The placeholder wallet key is not a curve point; encryption is not at issue.
  client.encrypt = async () => 'encrypted'
  Object.assign(client.pool, {
    ensureRelay: async () => ({}),
    subscribe: () => ({ close() {} }),
    publish: published,
    publishTimeout
  })
  return published
}

describe('a payment whose wallet relay fails (real SDK)', () => {
  afterEach(() => {
    closeServerNwcClient(connectionString)
    vi.restoreAllMocks()
  })

  it('proves nothing was sent when no relay can be reached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = await getServerNwcClient(connectionString)
    const publish = vi.spyOn(
      (client as unknown as { pool: { publish: () => unknown } }).pool,
      'publish'
    )

    const error = await payError()

    expect(error).toBeInstanceOf(PaymentRejectedError)
    expect(preFlightRejectionCode(error)).toBe('NOT_SENT')
    expect(publish).not.toHaveBeenCalled()
  })

  it('keeps the outcome unknown when the relay drops while publishing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const published = await connectedRelay(() =>
      Promise.reject(new Error('relay connection closed'))
    )

    const error = await payError()

    expect(published).toHaveBeenCalledOnce()
    expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
  })

  it('keeps the outcome unknown when the relay never confirms the request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const published = await connectedRelay(() => new Promise(() => {}), 20)

    const error = await payError()

    expect(published).toHaveBeenCalledOnce()
    expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
  })
})
