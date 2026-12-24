import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lookupMock, requestMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  requestMock: vi.fn()
}))

vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return {
    ...actual,
    lookup: lookupMock,
    default: { ...actual, lookup: lookupMock }
  }
})
vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return {
    ...actual,
    request: requestMock,
    default: { ...actual, request: requestMock }
  }
})
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveLocalDestination: vi.fn(async () => null),
  resolveSelfOrigin: vi.fn(async () => 'https://lawallet.example')
}))

import { fetchDestinationMetadata, pinnedRequest } from '@/lib/proxy/lnurl'
import { postNotificationWebhook } from '@/lib/remote-wallet-notifications/webhook'
import { deliverVoucher } from '@/lib/vouchers/deliver'
import {
  fetchVoucherStatus,
  refreshVoucherAtService
} from '@/lib/vouchers/status'

const PUBLIC = [{ address: '93.184.216.34', family: 4 }]
const PRIVATE = [{ address: '10.0.0.5', family: 4 }]

/** Every request answers with the next queued response. */
function answer(
  ...responses: Array<{
    status: number
    body?: string
    headers?: Record<string, string>
  }>
) {
  requestMock.mockImplementation(
    (_url: unknown, _opts: unknown, onResponse: (res: unknown) => void) => ({
      once() {
        return this
      },
      end() {
        const next = responses.shift() ?? { status: 500 }
        const res = {
          statusCode: next.status,
          headers: next.headers ?? {},
          on(event: string, handler: (chunk: Buffer) => void) {
            if (event === 'data') handler(Buffer.from(next.body ?? ''))
            return res
          },
          once(event: string, handler: () => void) {
            if (event === 'end') handler()
            return res
          }
        }
        onResponse(res)
      }
    })
  )
}

/** `public.example` is on the internet, `internal.example` is not. */
function resolveByName() {
  lookupMock.mockImplementation(async (hostname: string) =>
    hostname === 'internal.example' ? PRIVATE : PUBLIC
  )
}

const redirectToPrivate = {
  status: 302,
  headers: { location: 'https://internal.example/secret' }
}

beforeEach(() => {
  lookupMock.mockReset()
  requestMock.mockReset()
  vi.stubEnv('NODE_ENV', 'production')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('pinnedRequest', () => {
  it('pins the socket to the checked address and does not resolve the host itself', async () => {
    answer({ status: 200, body: 'ok' })

    const response = await pinnedRequest(
      new URL('https://public.example/x'),
      { address: '93.184.216.34', family: 4 },
      {
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
        maxBytes: 16,
        label: 'Peer'
      }
    )

    expect(response.status).toBe(200)
    expect(response.body.toString()).toBe('ok')
    expect(lookupMock).not.toHaveBeenCalled()
    const pinned = await new Promise(resolve =>
      requestMock.mock.calls[0][1].lookup(
        'public.example',
        {},
        (_err: unknown, address: string) => resolve(address)
      )
    )
    expect(pinned).toBe('93.184.216.34')
  })
})

describe('LUD-16 proxy destination', () => {
  it('refuses a hostname that resolves to a private address', async () => {
    lookupMock.mockResolvedValue(PRIVATE)

    await expect(
      fetchDestinationMetadata('alice@internal.example')
    ).rejects.toThrow(/private network/)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('refuses a redirect to a private address', async () => {
    resolveByName()
    answer(redirectToPrivate)

    await expect(
      fetchDestinationMetadata('alice@public.example')
    ).rejects.toThrow(/private network/)
    expect(requestMock).toHaveBeenCalledTimes(1)
  })
})

describe('notification webhook', () => {
  const input = {
    requestId: 'a'.repeat(64),
    eventKey: 'event-key',
    body: '{}'
  }

  it('refuses a hostname that resolves to a private address', async () => {
    lookupMock.mockResolvedValue(PRIVATE)

    await expect(
      postNotificationWebhook({
        ...input,
        url: 'https://internal.example/hook'
      })
    ).rejects.toThrow(/private network/)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('does not follow a redirect to a private address', async () => {
    resolveByName()
    answer(redirectToPrivate)

    await expect(
      postNotificationWebhook({ ...input, url: 'https://public.example/hook' })
    ).resolves.toEqual({ status: 302, body: '' })
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(lookupMock).toHaveBeenCalledTimes(1)
  })
})

describe('voucher delivery', () => {
  const input = { nonce: 'nonce', voucherEvent: { id: 'event' } }

  it('refuses a hostname that resolves to a private address', async () => {
    lookupMock.mockResolvedValue(PRIVATE)

    await expect(
      deliverVoucher({ ...input, address: 'alice@internal.example' })
    ).rejects.toThrow(/private network/)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('does not follow a redirect to a private address', async () => {
    resolveByName()
    answer(redirectToPrivate)

    await expect(
      deliverVoucher({ ...input, address: 'alice@public.example' })
    ).rejects.toThrow('Recipient returned invalid JSON')
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(lookupMock).toHaveBeenCalledTimes(1)
  })

  it('refuses a callback on a private address', async () => {
    resolveByName()
    answer({
      status: 200,
      body: JSON.stringify({
        tag: 'payRequest',
        callback: 'https://internal.example/cb',
        allowVouchers: true
      })
    })

    await expect(
      deliverVoucher({ ...input, address: 'alice@public.example' })
    ).rejects.toThrow(/private network/)
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    const pending = deliverVoucher({ ...input, address: 'alice@slow.example' })
    const rejected = expect(pending).rejects.toThrow(
      'Recipient DNS lookup timed out'
    )
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
  })
})

describe('coupon service', () => {
  it('refuses a hostname that resolves to a private address', async () => {
    lookupMock.mockResolvedValue(PRIVATE)

    await expect(
      fetchVoucherStatus({
        claimUrl: 'https://internal.example/claim',
        nonce: 'nonce'
      })
    ).rejects.toThrow(/private network/)
    await expect(
      refreshVoucherAtService({
        refreshUrl: 'https://internal.example/refresh',
        nonce: 'nonce',
        idempotencyKey: 'key'
      })
    ).rejects.toThrow(/private network/)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('does not follow a redirect to a private address', async () => {
    resolveByName()
    answer(redirectToPrivate, redirectToPrivate)

    await expect(
      fetchVoucherStatus({
        claimUrl: 'https://public.example/claim',
        nonce: 'nonce'
      })
    ).rejects.toThrow('Coupon service responded 302')
    await expect(
      refreshVoucherAtService({
        refreshUrl: 'https://public.example/refresh',
        nonce: 'nonce',
        idempotencyKey: 'key'
      })
    ).rejects.toThrow('Coupon service responded 302')
    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(lookupMock).toHaveBeenCalledTimes(2)
  })

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    const pending = fetchVoucherStatus({
      claimUrl: 'https://slow.example/claim',
      nonce: 'nonce'
    })
    const rejected = expect(pending).rejects.toThrow(
      'Coupon service DNS lookup timed out'
    )
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
  })
})
