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
vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    request: requestMock,
    default: { ...actual, request: requestMock }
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

/** The socket fails before any response arrives. */
function socketError() {
  requestMock.mockImplementation(() => {
    let onError: (error: Error) => void = () => {}
    return {
      once(event: string, handler: (error: Error) => void) {
        if (event === 'error') onError = handler
        return this
      },
      end() {
        onError(new Error('ECONNRESET'))
      }
    }
  })
}

/** `public.example` is on the internet, `internal.example` is not. */
function resolveByName() {
  lookupMock.mockImplementation(async (hostname: string) =>
    hostname === 'internal.example' ? PRIVATE : PUBLIC
  )
}

/** A lookup that never answers fails `pending` at `ms`, and not a moment before. */
async function expectDnsTimeoutAt(
  pending: Promise<unknown>,
  ms: number,
  error: { message: string; statusCode?: number }
) {
  let settled = false
  const rejected = expect(
    pending.finally(() => {
      settled = true
    })
  ).rejects.toMatchObject(error)
  await vi.advanceTimersByTimeAsync(ms - 1)
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await rejected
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
      [{ address: '93.184.216.34', family: 4 }],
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

  it('refuses a declared length over the limit without waiting for the body', async () => {
    const destroy = vi.fn()
    requestMock.mockImplementation(
      (_url: unknown, _opts: unknown, onResponse: (res: unknown) => void) => ({
        once() {
          return this
        },
        end() {
          // Headers only: the body never arrives.
          onResponse({
            statusCode: 200,
            headers: { 'content-length': '17' },
            destroy,
            on: () => {
              throw new Error('the body must not be read')
            }
          })
        }
      })
    )

    await expect(
      pinnedRequest(
        new URL('https://public.example/x'),
        [{ address: '93.184.216.34', family: 4 }],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 1000,
          maxBytes: 16,
          label: 'Peer'
        }
      )
    ).rejects.toThrow('Peer response is too large')
    expect(destroy).toHaveBeenCalled()
  })

  it('cuts a response off at the size limit', async () => {
    requestMock.mockImplementation(
      (_url: unknown, _opts: unknown, onResponse: (res: unknown) => void) => ({
        once() {
          return this
        },
        end() {
          let onError: (error: Error) => void = () => {}
          const res = {
            statusCode: 200,
            headers: {},
            destroy: (error: Error) => onError(error),
            on(event: string, handler: (chunk: string) => void) {
              // A string chunk, as a stream with an encoding set would send.
              if (event === 'data')
                queueMicrotask(() => handler('x'.repeat(17)))
              return res
            },
            once(event: string, handler: (error: Error) => void) {
              if (event === 'error') onError = handler
              return res
            }
          }
          onResponse(res)
        }
      })
    )

    await expect(
      pinnedRequest(
        new URL('http://public.example/x'),
        [{ address: '93.184.216.34', family: 4 }],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 1000,
          maxBytes: 16,
          label: 'Peer'
        }
      )
    ).rejects.toThrow('Peer response is too large')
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

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    await expectDnsTimeoutAt(
      fetchDestinationMetadata('alice@slow.example'),
      7_000,
      { message: 'Destination DNS lookup timed out' }
    )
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

  it('reports a recipient that cannot be reached', async () => {
    resolveByName()
    socketError()

    await expect(
      deliverVoucher({ ...input, address: 'alice@public.example' })
    ).rejects.toThrow('Could not reach the recipient')
  })

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    await expectDnsTimeoutAt(
      deliverVoucher({ ...input, address: 'alice@slow.example' }),
      10_000,
      { message: 'Recipient DNS lookup timed out', statusCode: 503 }
    )
  })

  it('reports a name that does not resolve as unavailable', async () => {
    lookupMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))

    await expect(
      deliverVoucher({ ...input, address: 'alice@nowhere.example' })
    ).rejects.toMatchObject({
      message: 'Recipient address does not resolve',
      statusCode: 503
    })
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

  it('reports a service that cannot be reached, or that answers something other than JSON', async () => {
    resolveByName()
    const status = () =>
      fetchVoucherStatus({
        claimUrl: 'https://public.example/claim',
        nonce: 'nonce'
      })

    socketError()
    await expect(status()).rejects.toThrow('Could not reach the coupon service')

    answer({ status: 200, body: '<html>' })
    await expect(status()).rejects.toThrow(
      'Coupon service returned invalid JSON'
    )

    answer({ status: 200, body: '{}' })
    await expect(status()).resolves.toMatchObject({ status: null })
  })

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    await expectDnsTimeoutAt(
      fetchVoucherStatus({
        claimUrl: 'https://slow.example/claim',
        nonce: 'nonce'
      }),
      10_000,
      { message: 'Coupon service DNS lookup timed out', statusCode: 503 }
    )
  })

  it('reports a name that does not resolve as unavailable', async () => {
    lookupMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))

    await expect(
      fetchVoucherStatus({
        claimUrl: 'https://nowhere.example/claim',
        nonce: 'nonce'
      })
    ).rejects.toMatchObject({
      message: 'Coupon service URL does not resolve',
      statusCode: 503
    })
  })
})

describe('voucher services on this machine, in development', () => {
  it('pins localhost to the loopback address without a lookup', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    answer(
      { status: 200, body: '{}' },
      { status: 200, body: JSON.stringify({ tag: 'other' }) }
    )

    await fetchVoucherStatus({
      claimUrl: 'http://localhost:4000/claim',
      nonce: 'nonce'
    })
    await deliverVoucher({
      nonce: 'nonce',
      voucherEvent: { id: 'event' },
      address: 'alice@localhost:4000'
    }).catch(() => {})

    expect(lookupMock).not.toHaveBeenCalled()
    expect(requestMock).toHaveBeenCalledTimes(2)
    for (const [, options] of requestMock.mock.calls) {
      const pinned = vi.fn()
      options.lookup('localhost', { all: true }, pinned)
      expect(pinned).toHaveBeenCalledWith(null, [
        { address: '127.0.0.1', family: 4 }
      ])
    }
  })
})

describe('a private address in fifth place', () => {
  it.each([
    [
      'the LUD-16 proxy',
      () => fetchDestinationMetadata('alice@destination.example')
    ],
    [
      'the notification webhook',
      () =>
        postNotificationWebhook({
          url: 'https://destination.example/hook',
          requestId: 'r',
          eventKey: 'k',
          body: '{}'
        })
    ],
    [
      'voucher delivery',
      () =>
        deliverVoucher({
          nonce: 'nonce',
          voucherEvent: { id: 'event' },
          address: 'alice@destination.example'
        })
    ],
    [
      'the coupon service',
      () =>
        fetchVoucherStatus({
          claimUrl: 'https://destination.example/claim',
          nonce: 'nonce'
        })
    ]
  ])('still refuses the name: %s', async (_, send) => {
    lookupMock.mockResolvedValue([
      ...Array.from({ length: 4 }, () => PUBLIC[0]),
      ...PRIVATE
    ])
    answer({ status: 200, body: '{}' })

    await expect(send()).rejects.toThrow(/private/i)
    expect(requestMock).not.toHaveBeenCalled()
  })
})
