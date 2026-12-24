import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'

const poolMock = vi.hoisted(() => ({ publish: vi.fn(), close: vi.fn() }))
vi.mock('nostr-tools', async importOriginal => ({
  ...(await importOriginal<typeof import('nostr-tools')>()),
  SimplePool: vi.fn(function () {
    return poolMock
  })
}))

const KEY_HEX = 'a'.repeat(64)
vi.mock('@/lib/nostr/zap-receipts', () => ({
  getZapReceiptSigner: vi.fn(async () => ({ privateKeyHex: KEY_HEX }))
}))

import { SimplePool } from 'nostr-tools'
import { PublicOnlyWebSocket } from '@/lib/wallet/relay-guard'
import { publishZapReceipt } from '@/lib/proxy/nostr'
import { publishNotificationNostrEvent } from '@/lib/remote-wallet-notifications/nostr'

const RELAYS = ['wss://relay.example']
const zapRequest = finalizeEvent(
  {
    kind: 9734,
    created_at: 1_700_000_000,
    content: '',
    tags: [
      ['p', 'b'.repeat(64)],
      ['relays', ...RELAYS]
    ]
  },
  generateSecretKey()
)
const zapTo = (relays: string[]) => {
  const event = finalizeEvent(
    {
      kind: 9734,
      created_at: 1_700_000_000,
      content: '',
      tags: [
        ['p', 'b'.repeat(64)],
        ['relays', ...relays]
      ]
    },
    generateSecretKey()
  )
  return { ...receipt, zapRequest: event }
}
const receipt = {
  zapRequest,
  zapRequestJson: JSON.stringify(zapRequest),
  payerInvoice: 'lnbc1',
  privateKeyHex: KEY_HEX,
  createdAtSeconds: 1_700_000_001
}
const notification = {
  deliveryId: 'delivery-1',
  createdAt: new Date('2026-07-02T00:00:00Z'),
  kind: 30078,
  recipient: 'b'.repeat(64),
  relays: RELAYS,
  contentTemplate: '{{payload}}',
  encrypt: false,
  payload: { amount: 21 }
}

beforeEach(() => {
  vi.useFakeTimers()
  poolMock.publish.mockReset()
  poolMock.close.mockReset()
})
afterEach(() => vi.useRealTimers())

/** Lets the publish reach its relays, then passes `ms` of silence. */
async function silence<T>(pending: Promise<T>, ms: number) {
  const settled = pending.then(
    value => ({ value }),
    (error: Error) => ({ error })
  )
  await vi.advanceTimersByTimeAsync(ms)
  return settled
}

describe('relay publication', () => {
  it('publishes a zap receipt as soon as one relay accepts it', async () => {
    poolMock.publish.mockReturnValue([Promise.resolve('ok')])

    const { event } = await publishZapReceipt(receipt)

    expect(poolMock.publish).toHaveBeenCalledWith(RELAYS, event)
    expect(poolMock.close).toHaveBeenCalledWith(RELAYS)
  })

  it('stops waiting for a zap receipt after 30 s of silent relays', async () => {
    poolMock.publish.mockReturnValue([new Promise(() => {})])

    const outcome = await silence(publishZapReceipt(receipt), 30_000)

    expect(outcome).toEqual({
      error: new Error('Zap receipt relay publication timed out')
    })
    expect(poolMock.close).toHaveBeenCalledWith(RELAYS)
  })

  it('publishes a wallet notification as soon as one relay accepts it', async () => {
    poolMock.publish.mockReturnValue([Promise.resolve('ok')])

    const { eventId } = await publishNotificationNostrEvent(notification)

    expect(eventId).toMatch(/^[0-9a-f]{64}$/)
    expect(poolMock.close).toHaveBeenCalledWith(RELAYS)
  })

  it('stops waiting for a wallet notification after 15 s of silent relays', async () => {
    poolMock.publish.mockReturnValue([new Promise(() => {})])

    const outcome = await silence(
      publishNotificationNostrEvent(notification),
      15_000
    )

    expect(outcome).toEqual({
      error: new Error('Nostr relay publication timed out')
    })
    expect(poolMock.close).toHaveBeenCalledWith(RELAYS)
  })

  it.each([
    ['a zap receipt', (relays: string[]) => publishZapReceipt(zapTo(relays))],
    [
      'a wallet notification',
      (relays: string[]) =>
        publishNotificationNostrEvent({ ...notification, relays })
    ]
  ])('leaves private relays out of %s', async (_label, publish) => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
    poolMock.publish.mockReturnValue([Promise.resolve('ok')])

    await publish(['ws://10.0.0.5', 'wss://93.184.216.34'])
    expect(poolMock.publish).toHaveBeenCalledExactlyOnceWith(
      ['wss://93.184.216.34'],
      expect.anything()
    )
    expect(SimplePool).toHaveBeenLastCalledWith({
      websocketImplementation: PublicOnlyWebSocket
    })

    await expect(publish(['ws://10.0.0.5'])).rejects.toThrow(
      'No relay to publish to'
    )
    expect(poolMock.publish).toHaveBeenCalledOnce()
    vi.unstubAllEnvs()
  })
})
