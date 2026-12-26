// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  pinSanitizedLocation,
  sanitizePagePath,
  trackEvent
} from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'

const gtag = vi.fn()

beforeEach(() => {
  gtag.mockReset()
  window.gtag = gtag
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  delete window.gtag
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('trackEvent', () => {
  it('sends a categorical event with its parameters', () => {
    trackEvent(AnalyticsEvent.ADDRESS_MODE_CHANGED, {
      mode: 'ALIAS',
      count: 3,
      primary: false
    })

    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag).toHaveBeenCalledWith('event', 'address_mode_changed', {
      mode: 'ALIAS',
      count: 3,
      primary: false
    })
  })

  it('sends an event that has no parameters', () => {
    trackEvent(AnalyticsEvent.ADDRESS_DELETED)

    expect(gtag).toHaveBeenCalledWith('event', 'address_deleted', undefined)
  })

  it.each([
    [
      'an npub',
      'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdl7y9r'
    ],
    ['an nsec', `nsec1${'q'.repeat(58)}`],
    ['a hex pubkey', 'A'.repeat(64)],
    ['a lightning address', 'alice@lawallet.ar'],
    ['an NWC connection string', 'nostr+walletconnect://abc?secret=def'],
    ['a nostr: URI', 'nostr:note1abc'],
    ['an invoice', 'lnbc100n1pjexample'],
    [
      'an LNURL',
      'LNURL1DP68GURN8GHJ7MRWW4EXCTNXD9SHG6NPVCHXXMMD9AKXUATJDSKHQCTE8AEK2UMND9HKU0TZXQ'
    ]
  ])('drops a parameter that carries %s and keeps the others', (_, value) => {
    trackEvent(AnalyticsEvent.LOGIN_SUCCEEDED, { who: value, method: 'nsec' })

    expect(gtag).toHaveBeenCalledWith('event', 'login_succeeded', {
      method: 'nsec'
    })
    expect(JSON.stringify(gtag.mock.calls)).not.toContain(value)
  })

  it('drops the identifier in production too, without logging there', () => {
    vi.stubEnv('NODE_ENV', 'production')

    trackEvent(AnalyticsEvent.LOGIN_SUCCEEDED, { who: 'alice@lawallet.ar' })

    expect(gtag).toHaveBeenCalledWith('event', 'login_succeeded', {})
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('names the dropped parameter, never its value, in the development warning', () => {
    trackEvent(AnalyticsEvent.LOGIN_SUCCEEDED, { who: 'alice@lawallet.ar' })

    const warned = JSON.stringify(vi.mocked(console.warn).mock.calls)
    expect(warned).toContain('who')
    expect(warned).not.toContain('alice@lawallet.ar')
  })

  it('leaves out undefined parameters and keeps numbers that only look long', () => {
    trackEvent(AnalyticsEvent.CARD_CREATED, {
      design: undefined,
      amount: 1234567890,
      kind: 'SIMPLE'
    })

    expect(gtag).toHaveBeenCalledWith('event', 'card_created', {
      amount: 1234567890,
      kind: 'SIMPLE'
    })
  })

  it('does nothing while analytics is not loaded', () => {
    delete window.gtag

    expect(() =>
      trackEvent(AnalyticsEvent.LOGOUT, { method: 'nsec' })
    ).not.toThrow()
    expect(() => pinSanitizedLocation()).not.toThrow()
    expect(gtag).not.toHaveBeenCalled()
  })
})

describe('sanitizePagePath', () => {
  it.each(['invoice', 'lnurl', 'code', 'token', 'secret', 'pubkey', 'npub'])(
    'strips the %s query parameter and keeps the rest',
    key => {
      expect(
        sanitizePagePath(
          '/wallet/send',
          new URLSearchParams(`tab=pay&${key}=sensitive-value&ref=home`)
        )
      ).toBe('/wallet/send?tab=pay&ref=home')
    }
  )

  it('returns the bare path when only sensitive parameters were present', () => {
    expect(
      sanitizePagePath('/oauth/authorize', new URLSearchParams('code=abc'))
    ).toBe('/oauth/authorize')
  })

  it('does not modify the caller’s search parameters', () => {
    const params = new URLSearchParams('token=abc&tab=pay')
    sanitizePagePath('/wallet', params)

    expect(params.get('token')).toBe('abc')
  })
})
