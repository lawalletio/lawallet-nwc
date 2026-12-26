import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  getSettings,
  resolvePublicEndpoint,
  resolveApiUrl,
  resolveAddressDomain
} = vi.hoisted(() => ({
  getSettings: vi.fn(),
  resolvePublicEndpoint: vi.fn(),
  resolveApiUrl: vi.fn(),
  resolveAddressDomain: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/settings', () => ({ getSettings }))
vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint,
  resolveApiUrl,
  resolveAddressDomain
}))

import {
  resolveLocalDestination,
  resolveSelfOrigin
} from '@/lib/proxy/local-destination'

const originalPort = process.env.PORT

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.PORT
  getSettings.mockResolvedValue({ endpoint: '' })
  resolvePublicEndpoint.mockResolvedValue({
    host: 'pay.example.com',
    url: 'https://pay.example.com'
  })
  resolveApiUrl.mockResolvedValue('https://app.example.com')
  resolveAddressDomain.mockResolvedValue('pay.example.com')
})

afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT
  else process.env.PORT = originalPort
})

describe('origin this instance calls itself on', () => {
  it.each([
    [
      'the configured endpoint, without its path',
      'https://api.example.com/base/',
      undefined,
      'https://api.example.com'
    ],
    [
      'https for an endpoint configured without a scheme',
      ' api.example.com:8443 ',
      undefined,
      'https://api.example.com:8443'
    ],
    [
      'the configured endpoint over the local port',
      'http://lan.example.com:3000',
      '4000',
      'http://lan.example.com:3000'
    ],
    [
      'loopback on the listening port when no endpoint is configured',
      '',
      '4000',
      'http://127.0.0.1:4000'
    ],
    [
      'the public endpoint when neither an endpoint nor a port is known',
      undefined,
      undefined,
      'https://pay.example.com'
    ]
  ])('is %s', async (_case, endpoint, port, expected) => {
    getSettings.mockResolvedValue({ endpoint })
    if (port) process.env.PORT = port

    expect(await resolveSelfOrigin()).toBe(expected)
  })
})

describe('local destination recognition', () => {
  it.each([
    'bob',
    '@pay.example.com',
    'bob@',
    'bob@localhost',
    'b ob@pay.example.com'
  ])(
    'treats %j, which is not a lightning address, as not local',
    async value => {
      expect(await resolveLocalDestination(value)).toBeNull()
    }
  )

  it('matches whatever the case, and ignores a scheme or port on the configured host', async () => {
    process.env.PORT = '4000'
    resolveAddressDomain.mockResolvedValue('https://Pay.Example.com:8443')
    resolvePublicEndpoint.mockResolvedValue({
      host: 'other.example.com',
      url: 'https://other.example.com'
    })

    expect(await resolveLocalDestination('Bob@PAY.example.com')).toEqual({
      username: 'bob',
      origin: 'http://127.0.0.1:4000'
    })
  })

  it("treats the destination as remote when this instance's hosts are blank or unparseable", async () => {
    resolvePublicEndpoint.mockResolvedValue({ host: '  ', url: '' })
    resolveAddressDomain.mockResolvedValue('pay example com')
    resolveApiUrl.mockResolvedValue('https://app.example.com')

    expect(await resolveLocalDestination('bob@pay.example.com')).toBeNull()
  })

  // Answering "remote" here would skip the cycle check and the hop count.
  it("fails, rather than calling the destination remote, when this instance's hosts cannot be read", async () => {
    resolvePublicEndpoint.mockRejectedValue(new Error('db down'))

    await expect(
      resolveLocalDestination('bob@pay.example.com')
    ).rejects.toThrow('db down')
  })
})
