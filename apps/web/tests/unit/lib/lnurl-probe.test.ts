import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { stubFetch } from '@/tests/helpers/stub-fetch'
import { requestFromFetchStub } from '@/tests/helpers/https-from-fetch'
import {
  probeLightningAddressCapabilities,
  probeLud21Support,
  resolveInvoice
} from '@/lib/lnurl-probe'
import { logger } from '@/lib/logger'

const { lookupMock, requestMock, selfOriginMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  requestMock: vi.fn(),
  selfOriginMock: vi.fn()
}))

// The SSRF guard resolves every host before fetching; keep tests off real DNS.
vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
  default: { lookup: lookupMock }
}))
vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return {
    ...actual,
    request: requestMock,
    default: { ...actual, request: requestMock }
  }
})
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveSelfOrigin: selfOriginMock
}))
vi.mock('@/lib/proxy/self-call', () => ({
  selfCallHeaders: (url: URL) => ({ 'x-lawallet-self-call': url.pathname })
}))

const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]

beforeEach(() => {
  vi.clearAllMocks()
  lookupMock.mockResolvedValue(PUBLIC_IP)
  selfOriginMock.mockResolvedValue('https://lawallet.example')
  // Remote hops are answered from the `fetch` stub of each test.
  requestMock.mockImplementation(requestFromFetchStub)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const UNREACHABLE = /^Lightning address is not reachable$/
const CALLBACK_UNREACHABLE = /^Lightning address callback is not reachable$/

/** Why the last request failed. Only the log says it. */
function loggedReason(): string {
  const [fields] = vi.mocked(logger.warn).mock.lastCall as unknown as [
    { err: Error }
  ]
  return fields.err.message
}

function mockFetchSequence(handlers: Array<() => Partial<Response>>) {
  let i = 0
  stubFetch(async () => handlers[i++]() as Response)
}

describe('probeLud21Support', () => {
  it('resolves when metadata is payRequest, price in range, and callback returns verify', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000_000
        })
      }),
      () => ({
        ok: true,
        json: async () => ({
          pr: 'lnbc1...',
          verify: 'https://example.com/verify/xyz'
        })
      })
    ])

    await expect(
      probeLud21Support('admin@example.com', 21)
    ).resolves.toBeUndefined()
  })

  it('rejects when callback response omits verify URL', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000_000
        })
      }),
      () => ({
        ok: true,
        json: async () => ({ pr: 'lnbc1...' }) // no verify
      })
    ])

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      /LUD-21 verify/i
    )
  })

  it('rejects when metadata tag is not payRequest', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({ tag: 'withdrawRequest', callback: 'x' })
      })
    ])

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      /LUD-16 payRequest/i
    )
  })

  it('rejects when price is outside the sendable range', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 100_000_000, // 100_000 sats floor
          maxSendable: 1_000_000_000
        })
      })
    ])

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      /outside the sendable range/i
    )
  })

  it('rejects on network error reaching the metadata endpoint', async () => {
    stubFetch(async () => {
      throw new Error('ENETUNREACH')
    }) as any

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      /not reachable/i
    )
  })

  it('rejects on invalid lightning address format', async () => {
    await expect(probeLud21Support('not-an-address', 21)).rejects.toThrow(
      /Invalid lightning address/i
    )
  })

  it('rejects when provider returns HTTP 404 for metadata', async () => {
    mockFetchSequence([() => ({ ok: false, status: 404 })])

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      /HTTP 404/
    )
  })
})

describe('probeLightningAddressCapabilities', () => {
  it('passes all checks when LUD-16, LUD-21, and NIP-57 are supported', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000_000,
          allowsNostr: true,
          nostrPubkey: 'a'.repeat(64)
        })
      }),
      () => ({
        ok: true,
        json: async () => ({
          pr: 'lnbc1...',
          verify: 'https://example.com/verify/xyz'
        })
      })
    ])

    const result = await probeLightningAddressCapabilities('Admin@Example.com')

    expect(result.address).toBe('admin@example.com')
    expect(result.canSave).toBe(true)
    expect(result.checks.lud16.ok).toBe(true)
    expect(result.checks.lud21.ok).toBe(true)
    expect(result.checks.nip57.ok).toBe(true)
  })

  it('blocks saving when LUD-16 metadata cannot be resolved', async () => {
    mockFetchSequence([() => ({ ok: false, status: 404 })])

    const result = await probeLightningAddressCapabilities('admin@example.com')

    expect(result.canSave).toBe(false)
    expect(result.checks.lud16.ok).toBe(false)
    expect(result.checks.lud16.message).toMatch(/HTTP 404/)
    expect(result.checks.lud21.ok).toBe(false)
    expect(result.checks.nip57.ok).toBe(false)
  })

  it.each([
    [
      'zaps without a usable key',
      { allowsNostr: true, nostrPubkey: 'npub1x' },
      'nip57',
      false,
      /nostrPubkey is missing or invalid/
    ],
    ['a comment budget', { commentAllowed: 140 }, 'lud12', true, /up to 140/],
    ['no comments', { commentAllowed: 0 }, 'lud12', false, /not accepted/]
  ] as const)(
    'reports %s',
    async (_, advertised, check, supported, message) => {
      const answer = () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000_000,
          ...advertised
        })
      })
      mockFetchSequence([answer, answer])

      const { checks } =
        await probeLightningAddressCapabilities('admin@example.com')

      expect(checks[check].ok).toBe(supported)
      expect(checks[check].message).toMatch(message)
    }
  )

  it.each([
    ['has no minimum', undefined, 1_000_000],
    ['starts at zero', 0, 1_000_000],
    ['ends before it starts', 5_000, 1_000]
  ])(
    'blocks saving an address whose range %s',
    async (_, minSendable, maxSendable) => {
      mockFetchSequence([
        () => ({
          ok: true,
          json: async () => ({
            tag: 'payRequest',
            callback: 'https://example.com/cb',
            minSendable,
            maxSendable
          })
        })
      ])

      const result =
        await probeLightningAddressCapabilities('admin@example.com')

      expect(result.canSave).toBe(false)
      expect(result.checks.lud16.message).toMatch(/invalid sendable range/)
    }
  )

  it('allows saving with warnings when optional LUD-21 and NIP-57 checks fail', async () => {
    mockFetchSequence([
      () => ({
        ok: true,
        json: async () => ({
          tag: 'payRequest',
          callback: 'https://example.com/cb',
          minSendable: 1_000,
          maxSendable: 1_000_000_000
        })
      }),
      () => ({
        ok: true,
        json: async () => ({ pr: 'lnbc1...' })
      })
    ])

    const result = await probeLightningAddressCapabilities('admin@example.com')

    expect(result.canSave).toBe(true)
    expect(result.checks.lud16.ok).toBe(true)
    expect(result.checks.lud21.ok).toBe(false)
    expect(result.checks.lud21.message).toMatch(/verify URL/)
    expect(result.checks.nip57.ok).toBe(false)
    expect(result.checks.nip57.message).toMatch(/NIP-57/)
  })
})

describe('resolveInvoice', () => {
  function metadataResponse(extra: Record<string, unknown> = {}) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag: 'payRequest',
        callback: 'https://example.com/cb',
        minSendable: 1_000,
        maxSendable: 1_000_000_000,
        ...extra
      })
    }
  }

  const invoiceResponse = {
    ok: true,
    status: 200,
    json: async () => ({
      pr: 'lnbc210n1test',
      verify: 'https://example.com/verify/xyz'
    })
  }

  function calledUrls(): string[] {
    return vi.mocked(global.fetch).mock.calls.map(call => String(call[0]))
  }

  it('omits the comment when the provider advertises no LUD-12 budget', async () => {
    mockFetchSequence([() => metadataResponse(), () => invoiceResponse])

    await expect(
      resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')
    ).resolves.toEqual({
      bolt11: 'lnbc210n1test',
      verify: 'https://example.com/verify/xyz'
    })

    // Sending `comment` to a provider that never advertised `commentAllowed`
    // is what made real providers answer HTTP 400 mid-registration.
    expect(calledUrls()[1]).not.toContain('comment=')
  })

  it('truncates the comment to the advertised commentAllowed budget', async () => {
    mockFetchSequence([
      () => metadataResponse({ commentAllowed: 10 }),
      () => invoiceResponse
    ])

    await resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')

    expect(calledUrls()[1]).toContain(
      `comment=${encodeURIComponent('LaWallet a')}`
    )
  })

  it('asks for no invoice when the amount is outside the range of the address', async () => {
    mockFetchSequence([
      () => metadataResponse({ minSendable: 50_000, maxSendable: 90_000 })
    ])

    await expect(resolveInvoice('admin@example.com', 21, 'x')).rejects.toThrow(
      'Amount 21 sats is outside the allowed range (50–90 sats)'
    )
    expect(calledUrls()).toHaveLength(1)
  })

  it.each([
    ['answers without an invoice', {}, /No payment request/],
    [
      'refuses with a reason in a 200',
      { status: 'ERROR', reason: 'Wallet offline' },
      /rejected invoice: Wallet offline/
    ],
    ['refuses without a reason', { status: 'ERROR' }, /unknown error/]
  ])('fails when the provider %s', async (_, body, message) => {
    mockFetchSequence([
      () => metadataResponse(),
      () => ({ ok: true, status: 200, json: async () => body })
    ])

    await expect(resolveInvoice('admin@example.com', 21, 'x')).rejects.toThrow(
      message
    )
  })

  it('reports the bare status when the error body is empty', async () => {
    mockFetchSequence([
      () => metadataResponse(),
      () => ({ ok: false, status: 400, text: async () => '' })
    ])

    await expect(resolveInvoice('admin@example.com', 21, 'x')).rejects.toThrow(
      /^Lightning address callback returned HTTP 400$/
    )
  })

  it('retries the callback once when the provider times out', async () => {
    let call = 0
    stubFetch(async () => {
      call++
      if (call === 1) return metadataResponse() as Response
      if (call === 2) throw new Error('This operation was aborted')
      return invoiceResponse as Response
    }) as any

    await expect(
      resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')
    ).resolves.toMatchObject({ bolt11: 'lnbc210n1test' })
    expect(call).toBe(3)
  })

  it('gives up with the provider error once the retries are spent', async () => {
    stubFetch(async (url: string) => {
      if (String(url).includes('/.well-known/')) {
        return metadataResponse() as Response
      }
      throw new Error('This operation was aborted')
    }) as any

    await expect(
      resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')
    ).rejects.toThrow(CALLBACK_UNREACHABLE)
    expect(loggedReason()).toMatch(/aborted/)
  })

  it('does not retry a provider verdict (HTTP 400)', async () => {
    let callbackCalls = 0
    stubFetch(async (url: string) => {
      if (String(url).includes('/.well-known/')) {
        return metadataResponse() as Response
      }
      callbackCalls++
      return { ok: false, status: 400, text: async () => '' } as Response
    }) as any

    await expect(
      resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')
    ).rejects.toThrow(/HTTP 400/)
    expect(callbackCalls).toBe(1)
  })

  it("carries the provider's own reason into the error message", async () => {
    stubFetch(async (url: string) => {
      if (String(url).includes('/.well-known/')) {
        return metadataResponse() as Response
      }
      return {
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({ status: 'ERROR', reason: 'Amount not allowed' })
      } as Response
    }) as any

    // Without this an operator only sees "returned HTTP 400" and cannot tell
    // a rejected amount from a rejected comment from a disabled account.
    await expect(
      resolveInvoice('admin@example.com', 21, 'LaWallet address: alice')
    ).rejects.toThrow(/HTTP 400: Amount not allowed/)
  })
})

describe('SSRF guard', () => {
  const payRequest = (callback: string) => ({
    ok: true,
    json: async () => ({
      tag: 'payRequest',
      callback,
      minSendable: 1_000,
      maxSendable: 1_000_000_000
    })
  })

  it.each([
    ['loopback', '127.0.0.1'],
    ['RFC 1918', '10.0.0.5'],
    ['link-local cloud metadata', '169.254.169.254'],
    ['CGNAT', '100.64.1.1'],
    ['IPv6 loopback', '::1'],
    ['IPv4-mapped IPv6', '::ffff:127.0.0.1']
  ])(
    'refuses a metadata host resolving to %s without fetching',
    async (_label, address) => {
      lookupMock.mockResolvedValue([
        { address, family: address.includes(':') ? 6 : 4 }
      ])
      const fetchMock = stubFetch()

      await expect(probeLud21Support('admin@evil.example', 21)).rejects.toThrow(
        UNREACHABLE
      )
      expect(loggedReason()).toMatch(/private network/i)
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('refuses an IP-literal metadata host without a DNS lookup', async () => {
    const fetchMock = stubFetch()

    const result = await probeLightningAddressCapabilities(
      'admin@169.254.169.254'
    )

    expect(result.canSave).toBe(false)
    expect(result.checks.lud16.message).toMatch(UNREACHABLE)
    expect(loggedReason()).toMatch(/private network/i)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(lookupMock).not.toHaveBeenCalled()
  })

  // An address on this instance: its callback is our own, reached from the
  // platform's shared egress address, so it must not spend the public budget.
  it('proves itself to its own origin, and to no other host', async () => {
    const fetchMock = stubFetch(async (url: string) =>
      url.includes('/.well-known/')
        ? (payRequest('https://lawallet.example/api/lud16/admin/cb') as any)
        : ({
            ok: true,
            status: 200,
            json: async () => ({ pr: 'lnbc1', verify: 'https://x.test/v' })
          } as any)
    )

    await probeLud21Support('admin@example.com', 21)

    const sent = fetchMock.mock.calls.map(call => [
      new URL(String(call[0])).host,
      ((call[1] as RequestInit).headers as Record<string, string>)[
        'x-lawallet-self-call'
      ]
    ])
    expect(sent).toEqual([
      ['example.com', undefined],
      ['lawallet.example', '/api/lud16/admin/cb']
    ])
  })

  it('refuses a callback that points at a private address', async () => {
    const fetchMock = stubFetch(
      async () => payRequest('https://169.254.169.254/latest/meta-data') as any
    )

    await expect(
      resolveInvoice('admin@example.com', 21, 'probe')
    ).rejects.toThrow(CALLBACK_UNREACHABLE)
    expect(loggedReason()).toMatch(/private network/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // The callback's host and port come from the other server: an answer that
  // varied with the reason would describe whatever is listening there.
  it('says the same thing whatever stopped the callback, and logs which', async () => {
    const refusedBySocket = (message: string) => () => {
      const request = {
        once: (event: string, handler: (error: Error) => void) => {
          if (event === 'error') queueMicrotask(() => handler(Error(message)))
          return request
        },
        end: () => {}
      }
      return request
    }
    const reasons: Array<[string, () => void]> = [
      ...[
        'connect ECONNREFUSED 93.184.216.35:8080',
        'write EPROTO 80:SSL routines:wrong version number',
        "Host: x. is not in the cert's altnames: DNS:other.example",
        'The operation was aborted due to timeout'
      ].map((message): [string, () => void] => [
        message,
        () => requestMock.mockImplementationOnce(refusedBySocket(message))
      ]),
      [
        'Destination LNURL resolves to a private network',
        () => lookupMock.mockResolvedValueOnce([{ address: '10.0.0.5' }])
      ],
      [
        'getaddrinfo ENOTFOUND pay.example.com',
        () =>
          lookupMock.mockRejectedValueOnce(
            new Error('getaddrinfo ENOTFOUND pay.example.com')
          )
      ]
    ]

    const answers: string[] = []
    for (const [reason, arrange] of reasons) {
      // The metadata request succeeds; the next one meets the failure.
      stubFetch(async () => {
        arrange()
        return payRequest('https://pay.example.com:8080/cb') as any
      })
      const { checks } =
        await probeLightningAddressCapabilities('admin@example.com')
      expect(checks.lud16.ok).toBe(true)
      expect(loggedReason()).toBe(reason)
      answers.push(checks.lud21.message)
    }

    expect(new Set(answers)).toEqual(
      new Set(['Lightning address callback is not reachable'])
    )
  })

  it('does not repeat a body it could not parse', async () => {
    stubFetch(async () => ({ ok: true, text: async () => '<p>inside</p>' }))

    const { checks } =
      await probeLightningAddressCapabilities('admin@example.com')
    expect(checks.lud16.message).toBe(
      'Lightning address did not return valid JSON'
    )
  })

  it.each(['<p>inside</p>', 'null', '[]', '"text"'])(
    'says the same when the callback answers %s instead of an object',
    async body => {
      mockFetchSequence([
        () => payRequest('https://example.com/cb'),
        () => ({ ok: true, text: async () => body })
      ])

      await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
        /^Lightning address callback did not return valid JSON$/
      )
    }
  )

  it('refuses an answer with a content-encoding, once, and logs why', async () => {
    const fetchMock = stubFetch(
      async () =>
        ({
          ok: true,
          headers: new Headers({ 'content-encoding': 'gzip' }),
          text: async () => 'gzip bytes'
        }) as Response
    )

    await expect(
      resolveInvoice('admin@example.com', 21, 'probe')
    ).rejects.toThrow(UNREACHABLE)
    expect(loggedReason()).toBe('Unrequested content-encoding: gzip')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reads a plain answer that a server labels with a charset', async () => {
    stubFetch(
      async () =>
        ({
          ...payRequest('https://example.com/cb'),
          headers: new Headers({ 'content-encoding': 'utf-8' })
        }) as unknown as Response
    )

    const { checks } =
      await probeLightningAddressCapabilities('admin@example.com')
    expect(checks.lud16.ok).toBe(true)
  })

  it('refuses a plain-HTTP callback', async () => {
    const fetchMock = stubFetch(
      async () => payRequest('http://example.com/cb') as any
    )

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      CALLBACK_UNREACHABLE
    )
    expect(loggedReason()).toMatch(/must use HTTPS/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('re-checks redirect targets and refuses a bounce onto a private host', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'internal.example'
        ? [{ address: '10.0.0.1', family: 4 }]
        : PUBLIC_IP
    )
    const fetchMock = stubFetch(
      async () =>
        ({
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://internal.example/x' })
        }) as Response
    )

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      UNREACHABLE
    )
    expect(loggedReason()).toMatch(/private network/i)
    // Both the host that was asked for and the hop that failed.
    expect(logger.warn).toHaveBeenLastCalledWith(
      {
        host: 'example.com',
        err: expect.objectContaining({ failedHost: 'internal.example' })
      },
      'Lightning address request failed'
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry a refused callback target', async () => {
    lookupMock.mockImplementation(async (host: string) =>
      host === 'internal.example'
        ? [{ address: '10.0.0.1', family: 4 }]
        : PUBLIC_IP
    )
    stubFetch(async () => payRequest('https://internal.example/cb') as any)

    await expect(
      resolveInvoice('admin@example.com', 21, 'probe')
    ).rejects.toThrow(CALLBACK_UNREACHABLE)
    expect(loggedReason()).toMatch(/private network/i)
    const internalLookups = lookupMock.mock.calls.filter(
      ([host]) => host === 'internal.example'
    )
    expect(internalLookups).toHaveLength(1)
  })

  it('stops following redirects after the hop limit', async () => {
    const fetchMock = stubFetch(
      async () =>
        ({
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://example.com/loop' })
        }) as Response
    )

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      UNREACHABLE
    )
    expect(loggedReason()).toMatch(/Too many redirects/)
    // Initial request + MAX_REDIRECTS (3) follow-ups.
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('follows a redirect to another public host', async () => {
    const fetchMock = stubFetch(async (url: string) => {
      if (String(url).startsWith('https://example.com/.well-known/')) {
        return {
          ok: false,
          status: 301,
          headers: new Headers({
            location: 'https://www.example.com/.well-known/lnurlp/admin'
          })
        } as Response
      }
      if (String(url).startsWith('https://www.example.com/')) {
        return payRequest('https://example.com/cb') as any
      }
      return { ok: true, json: async () => ({ pr: 'lnbc1', verify: 'v' }) }
    })

    await expect(
      probeLud21Support('admin@example.com', 21)
    ).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('sends every remote hop on a socket pinned to the address it checked', async () => {
    lookupMock.mockImplementation(async (host: string) => [
      { address: host === 'example.com' ? '93.184.216.34' : '93.184.216.35' }
    ])
    stubFetch(async (url: string) =>
      String(url).includes('/.well-known/')
        ? (payRequest('https://pay.example.com/cb') as any)
        : { ok: true, json: async () => ({ pr: 'lnbc1', verify: 'v' }) }
    )

    await probeLud21Support('admin@example.com', 21)

    const sockets = requestMock.mock.calls.map(([url, options]) => {
      let pinned = ''
      options.lookup('', {}, (_error: unknown, address: string) => {
        pinned = address
      })
      return [(url as URL).hostname, pinned, options.agent]
    })
    expect(sockets).toEqual([
      ['example.com', '93.184.216.34', false],
      ['pay.example.com', '93.184.216.35', false]
    ])
    // One lookup per hop: the socket never resolves the name again.
    expect(lookupMock).toHaveBeenCalledTimes(2)
  })

  it("allows this instance's own HTTPS origin on a private network", async () => {
    lookupMock.mockResolvedValue([{ address: '100.101.102.103', family: 4 }])
    selfOriginMock.mockResolvedValue('https://lawallet.example')
    stubFetch(async (url: string) =>
      String(url).includes('/.well-known/')
        ? (payRequest('https://lawallet.example/api/lud16/admin/cb') as any)
        : { ok: true, json: async () => ({ pr: 'lnbc1', verify: 'v' }) }
    )

    await expect(
      probeLud21Support('admin@lawallet.example', 21)
    ).resolves.toBeUndefined()
    // There is no public address to pin to: it goes out as a plain fetch.
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('never trusts a plain-HTTP self origin (dev loopback)', async () => {
    selfOriginMock.mockResolvedValue('http://127.0.0.1:3000')
    const fetchMock = stubFetch(
      async () => payRequest('http://127.0.0.1:3000/api/dev/login') as any
    )

    await expect(probeLud21Support('admin@example.com', 21)).rejects.toThrow(
      CALLBACK_UNREACHABLE
    )
    expect(loggedReason()).toMatch(/must use HTTPS/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
