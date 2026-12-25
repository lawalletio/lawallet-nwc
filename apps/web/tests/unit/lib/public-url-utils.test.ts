import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildPublicHost,
  buildPublicUrl,
  isLanHostname,
  isLocalHost,
  parseEndpoint,
  platformOrigins,
  publicUrlNotConfigured
} from '@/lib/public-url-utils'

describe('platformOrigins', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('lists the URLs Vercel assigned', () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'Wallet.example.com')
    vi.stubEnv('VERCEL_URL', 'abc.vercel.app')
    expect(platformOrigins()).toEqual([
      'https://wallet.example.com',
      'https://abc.vercel.app'
    ])
  })

  it('leaves the production domain out of a preview deployment', () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'wallet.example.com')
    vi.stubEnv('VERCEL_BRANCH_URL', 'branch.vercel.app')
    expect(platformOrigins()).toEqual(['https://branch.vercel.app'])
  })
})

describe('publicUrlNotConfigured', () => {
  it('is a 503 with its own code, naming what to set', () => {
    expect(publicUrlNotConfigured()).toMatchObject({
      statusCode: 503,
      code: 'PUBLIC_URL_NOT_CONFIGURED',
      message: expect.stringMatching(/endpoint in Settings or PUBLIC_URL/)
    })
  })
})

describe('isLocalHost', () => {
  it.each(['localhost', 'localhost:3000', 'app.localhost', '127.0.0.1:2288'])(
    'accepts %s',
    host => expect(isLocalHost(host)).toBe(true)
  )

  it.each(['127.evil.com', '127.0.0.1.evil.com', 'localhost.evil.com'])(
    'rejects the public name %s',
    host => expect(isLocalHost(host)).toBe(false)
  )
})

describe('buildPublicHost', () => {
  it('trims and lowercases the configured domain', () => {
    expect(buildPublicHost(' App.Example.com ')).toBe('app.example.com')
  })

  it("returns '' when the domain is unset", () => {
    expect(buildPublicHost()).toBe('')
  })
})

describe('buildPublicUrl', () => {
  it('uses https for public hosts', () => {
    expect(buildPublicUrl('app.example.com')).toBe('https://app.example.com')
  })

  it('uses http for localhost-style hosts', () => {
    expect(buildPublicUrl('app.localhost:3000')).toBe(
      'http://app.localhost:3000'
    )
  })
})

describe('parseEndpoint', () => {
  it('returns null for empty or nullish input', () => {
    expect(parseEndpoint('')).toBeNull()
    expect(parseEndpoint('   ')).toBeNull()
    expect(parseEndpoint(undefined)).toBeNull()
    expect(parseEndpoint(null)).toBeNull()
  })

  it('preserves https scheme when present', () => {
    expect(parseEndpoint('https://app.example.com')).toEqual({
      protocol: 'https:',
      host: 'app.example.com'
    })
  })

  it('preserves http scheme when present', () => {
    expect(parseEndpoint('http://app.example.com')).toEqual({
      protocol: 'http:',
      host: 'app.example.com'
    })
  })

  it('preserves http scheme for localhost with port', () => {
    expect(parseEndpoint('http://localhost:3000')).toEqual({
      protocol: 'http:',
      host: 'localhost:3000'
    })
  })

  it('falls back to https when no scheme is provided', () => {
    expect(parseEndpoint('app.example.com')).toEqual({
      protocol: 'https:',
      host: 'app.example.com'
    })
  })

  it('falls back to http for bare localhost variants', () => {
    expect(parseEndpoint('localhost:3000')).toEqual({
      protocol: 'http:',
      host: 'localhost:3000'
    })
    expect(parseEndpoint('app.localhost:3000')).toEqual({
      protocol: 'http:',
      host: 'app.localhost:3000'
    })
    expect(parseEndpoint('127.0.0.1:8080')).toEqual({
      protocol: 'http:',
      host: '127.0.0.1:8080'
    })
  })

  it('trims whitespace, lowercases, and strips trailing slashes', () => {
    expect(parseEndpoint('  HTTPS://App.Example.Com/  ')).toEqual({
      protocol: 'https:',
      host: 'app.example.com'
    })
    expect(parseEndpoint('https://example.com///')).toEqual({
      protocol: 'https:',
      host: 'example.com'
    })
  })
})

describe('isLocalHost and isLanHostname', () => {
  it.each([
    ['localhost', true, true],
    ['app.localhost', true, true],
    ['127.0.0.1', true, true],
    ['127.0.0.1:3000', true, true],
    ['umbrel.local', false, true],
    ['192.168.1.10', false, true],
    ['example.com', false, false],
    // Public names that start like a local address.
    ['127.example.com', false, false],
    ['127.0.0.1.example.com', false, false],
    ['192.168.1.10.example.com', false, false]
  ])('%s is this machine: %s, on the local network: %s', (host, self, lan) => {
    expect(isLocalHost(host)).toBe(self)
    expect(isLanHostname(host)).toBe(lan)
  })
})
