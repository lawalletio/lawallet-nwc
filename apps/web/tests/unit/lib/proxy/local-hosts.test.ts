import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint: vi.fn(async () => ({
    host: 'pay.example.com',
    url: 'https://pay.example.com'
  })),
  resolveApiUrl: vi.fn(async () => 'https://app.example.com:8443'),
  resolveAddressDomain: vi.fn(async () => 'addr.example.com')
}))

import { localBlockedHosts } from '@/lib/proxy/local-hosts'

const configured = ['pay.example.com', 'addr.example.com', 'app.example.com']
const noHostHeader = { get: () => null }

describe('hosts that resolve back to this instance', () => {
  it.each([
    ['an unparseable URL', { headers: noHostHeader, url: 'not a url' }],
    ['neither a Host header nor a URL', { headers: noHostHeader }]
  ])(
    'lists only the configured hosts for a request with %s',
    async (_case, req) => {
      expect(await localBlockedHosts(req)).toEqual(configured)
    }
  )

  it('prefers the Host header over the request URL as the arrival host', async () => {
    const hosts = await localBlockedHosts({
      headers: { get: key => (key === 'host' ? 'alt.example.com' : null) },
      url: 'https://internal.example.com/api/lud16/alice'
    })

    expect(hosts).toEqual([...configured, 'alt.example.com'])
  })
})
