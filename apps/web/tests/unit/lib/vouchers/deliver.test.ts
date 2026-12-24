import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { delay, http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

// DNS is the only seam replaced: the requests themselves go through
// node:http(s) and are answered by MSW, so the scheme, the pinning decision
// and the body parsing all run for real.
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))

// A named import of `request` escapes MSW unless it is read off the module
// object: see the helper.
vi.mock('node:https', async original =>
  (await import('@/tests/helpers/msw-builtins')).interceptable(
    await original<typeof import('node:https')>()
  )
)
vi.mock('node:http', async original =>
  (await import('@/tests/helpers/msw-builtins')).interceptable(
    await original<typeof import('node:http')>()
  )
)

import { deliverVoucher } from '@/lib/vouchers/deliver'

const PUBLIC_IP = '93.184.216.34'
const PAY_REQUEST = 'https://wallet.example/.well-known/lnurlp/alice'
const CALLBACK = 'https://wallet.example/api/lud16/alice/cb'

const voucher = {
  address: 'alice@wallet.example',
  nonce: 'nonce-1',
  voucherEvent: { id: 'e'.repeat(64), kind: 30078, sig: 'f'.repeat(128) }
}

/** The recipient's LUD-16 document, and a recorder for what gets POSTed. */
function recipient(
  payRequest: unknown = {
    tag: 'payRequest',
    callback: CALLBACK,
    allowVouchers: true
  },
  answer: unknown = { status: 'ACCEPTED' }
) {
  const posted: unknown[] = []
  server.use(
    http.get(PAY_REQUEST, () => HttpResponse.json(payRequest as object)),
    http.post(CALLBACK, async ({ request }) => {
      posted.push(await request.json())
      return HttpResponse.json(answer as object)
    })
  )
  return posted
}

beforeEach(() => {
  lookup.mockReset()
  lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('deliverVoucher', () => {
  it('posts the signed voucher to the callback the recipient advertised', async () => {
    const posted = recipient()

    await expect(
      deliverVoucher({ ...voucher, comment: 'enjoy' })
    ).resolves.toEqual({ status: 'ACCEPTED' })
    expect(posted).toEqual([
      {
        action: 'voucher',
        nonce: 'nonce-1',
        voucher: voucher.voucherEvent,
        comment: 'enjoy'
      }
    ])
  })

  it('leaves the comment out of the transfer when there is none', async () => {
    const posted = recipient()

    await deliverVoucher(voucher)

    expect(posted[0]).not.toHaveProperty('comment')
  })

  it("hands back the recipient's refusal instead of treating it as delivered", async () => {
    recipient(undefined, { status: 'ERROR', reason: 'Sender not allowed' })

    await expect(deliverVoucher(voucher)).resolves.toEqual({
      status: 'ERROR',
      reason: 'Sender not allowed'
    })
  })

  it('refuses a recipient that is not a lightning address without any request', async () => {
    await expect(
      deliverVoucher({ ...voucher, address: 'not-an-address' })
    ).rejects.toThrow('Recipient must be a lightning address')
    expect(lookup).not.toHaveBeenCalled()
  })

  it('refuses a voucher with no signed event, which the recipient could not verify', async () => {
    const posted = recipient()

    await expect(
      deliverVoucher({ ...voucher, voucherEvent: null })
    ).rejects.toThrow('This voucher has no signed event')
    expect(lookup).not.toHaveBeenCalled()
    expect(posted).toEqual([])
  })

  it.each([
    ['a document that is not a payRequest', { tag: 'withdrawRequest' }],
    ['a payRequest with no callback', { tag: 'payRequest' }]
  ])('refuses %s', async (_label, payRequest) => {
    const posted = recipient(payRequest)

    await expect(deliverVoucher(voucher)).rejects.toThrow(
      'Recipient is not a lightning address'
    )
    expect(posted).toEqual([])
  })

  it.each([
    ['does not mention vouchers', {}],
    ['declines them', { allowVouchers: false }],
    // Only the literal `true` opts in: a truthy string is not consent.
    ['answers with a non-boolean', { allowVouchers: 'yes' }]
  ])('does not send the voucher to a wallet that %s', async (_label, flag) => {
    const posted = recipient({
      tag: 'payRequest',
      callback: CALLBACK,
      ...flag
    })

    await expect(deliverVoucher(voucher)).rejects.toThrow(
      'Recipient does not accept vouchers'
    )
    expect(posted).toEqual([])
  })

  it('does not post the voucher over plain http to a remote callback', async () => {
    const insecure = 'http://wallet.example/api/lud16/alice/cb'
    const posted: unknown[] = []
    server.use(
      http.get(PAY_REQUEST, () =>
        HttpResponse.json({
          tag: 'payRequest',
          callback: insecure,
          allowVouchers: true
        })
      ),
      http.post(insecure, async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json({ status: 'ACCEPTED' })
      })
    )

    await expect(deliverVoucher(voucher)).rejects.toThrow(
      'Recipient callback must use https'
    )
    expect(posted).toEqual([])
  })

  it('reports an answer that is neither ACCEPTED nor ERROR as an unknown outcome', async () => {
    recipient(undefined, { status: 'OK' })

    await expect(deliverVoucher(voucher)).resolves.toEqual({
      status: 'UNKNOWN',
      reason: 'Recipient returned an unrecognized response'
    })
  })

  // The recipient already holds the signed voucher here, so it may have taken
  // it: a second POST could hand it over twice.
  it.each([
    ['drops the connection', () => HttpResponse.error()],
    [
      'answers more than 32 KiB',
      () => HttpResponse.json({ status: 'ACCEPTED', pad: 'x'.repeat(40_000) })
    ],
    [
      'never answers',
      async () => {
        await delay('infinite')
        return HttpResponse.json({})
      }
    ]
  ])(
    'posts once and reports an unknown outcome when the recipient %s after the voucher was sent',
    async (_label, answer) => {
      // Shortens the 10 s upstream timeout so the silent recipient is cheap.
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200))
      const posted: unknown[] = []
      recipient()
      server.use(
        http.post(CALLBACK, async ({ request }) => {
          posted.push(await request.json())
          return answer()
        })
      )

      await expect(deliverVoucher(voucher)).resolves.toEqual({
        status: 'UNKNOWN',
        reason: 'Could not reach the recipient'
      })
      expect(posted).toHaveLength(1)
    }
  )

  it('fails with 503 when the recipient answers something that is not JSON', async () => {
    server.use(http.get(PAY_REQUEST, () => HttpResponse.text('<html>')))

    await expect(deliverVoucher(voucher)).rejects.toMatchObject({
      statusCode: 503,
      message: 'Recipient returned invalid JSON'
    })
  })

  it('fails with 503 when the recipient cannot be reached', async () => {
    server.use(http.get(PAY_REQUEST, () => HttpResponse.error()))

    await expect(deliverVoucher(voucher)).rejects.toMatchObject({
      statusCode: 503,
      message: 'Could not reach the recipient'
    })
  })

  it('stops reading a response larger than 32 KiB', async () => {
    server.use(
      http.get(PAY_REQUEST, () =>
        HttpResponse.json({ tag: 'payRequest', pad: 'x'.repeat(40 * 1024) })
      )
    )

    await expect(deliverVoucher(voucher)).rejects.toMatchObject({
      statusCode: 503
    })
  })

  it('fails with 503 when the recipient host does not resolve', async () => {
    lookup.mockResolvedValue([])
    const posted = recipient()

    await expect(deliverVoucher(voucher)).rejects.toMatchObject({
      statusCode: 503,
      message: 'Recipient address does not resolve'
    })
    expect(posted).toEqual([])
  })

  describe('in production', () => {
    beforeEach(() => {
      vi.stubEnv('NODE_ENV', 'production')
    })

    it.each([
      ['a private address', [{ address: '10.0.0.5', family: 4 }]],
      [
        // One public answer does not launder the private one next to it.
        'a mix of public and private addresses',
        [
          { address: PUBLIC_IP, family: 4 },
          { address: '192.168.1.10', family: 4 }
        ]
      ],
      [
        'the cloud metadata address',
        [{ address: '169.254.169.254', family: 4 }]
      ]
    ])(
      'never contacts a recipient whose host resolves to %s',
      async (_label, addresses) => {
        lookup.mockResolvedValue(addresses)
        const contacted = vi.fn()
        server.use(
          http.get(PAY_REQUEST, () => {
            contacted()
            return HttpResponse.json({})
          })
        )

        await expect(deliverVoucher(voucher)).rejects.toMatchObject({
          statusCode: 503,
          message: 'Recipient address resolves to a private network'
        })
        expect(contacted).not.toHaveBeenCalled()
      }
    )

    it.each(['alice@localhost:3000', 'alice@printer.local', 'alice@10.0.0.5'])(
      'never contacts the internal recipient %s',
      async address => {
        const contacted = vi.fn()
        server.use(
          http.all('*', () => {
            contacted()
            return HttpResponse.json({})
          })
        )

        await expect(
          deliverVoucher({ ...voucher, address })
        ).rejects.toMatchObject({
          statusCode: 503,
          message: 'Recipient address resolves to a private network'
        })
        expect(contacted).not.toHaveBeenCalled()
      }
    )

    it('checks the callback host too, not only the lightning address host', async () => {
      const internal = 'https://internal.example/cb'
      lookup.mockImplementation(async (hostname: string) =>
        hostname === 'internal.example'
          ? [{ address: '10.0.0.5', family: 4 }]
          : [{ address: PUBLIC_IP, family: 4 }]
      )
      const posted: unknown[] = []
      server.use(
        http.get(PAY_REQUEST, () =>
          HttpResponse.json({
            tag: 'payRequest',
            callback: internal,
            allowVouchers: true
          })
        ),
        http.post(internal, async ({ request }) => {
          posted.push(await request.json())
          return HttpResponse.json({ status: 'ACCEPTED' })
        })
      )

      await expect(deliverVoucher(voucher)).resolves.toEqual({
        status: 'UNKNOWN',
        reason: 'Recipient address resolves to a private network'
      })
      expect(posted).toEqual([])
    })
  })

  it('reaches a second instance on the same machine over http outside production', async () => {
    const posted: unknown[] = []
    server.use(
      http.get('http://localhost:3001/.well-known/lnurlp/bob', () =>
        HttpResponse.json({
          tag: 'payRequest',
          callback: 'http://localhost:3001/api/lud16/bob/cb',
          allowVouchers: true
        })
      ),
      http.post(
        'http://localhost:3001/api/lud16/bob/cb',
        async ({ request }) => {
          posted.push(await request.json())
          return HttpResponse.json({ status: 'ACCEPTED' })
        }
      )
    )

    await expect(
      deliverVoucher({ ...voucher, address: 'bob@localhost:3001' })
    ).resolves.toEqual({ status: 'ACCEPTED' })
    expect(posted).toHaveLength(1)
    // Loopback names are pinned without asking DNS.
    expect(lookup).not.toHaveBeenCalled()
  })
})
