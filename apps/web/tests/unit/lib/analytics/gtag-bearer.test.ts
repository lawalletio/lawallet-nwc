// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  pinSanitizedLocation,
  sanitizePagePath,
  sanitizeUrl
} from '@/lib/analytics/gtag'

const TOKEN = 'i2pMsyfxAKcawgG4CcXoHMmnHWYPM0WA2ob8D9dPLWE'
const LNURL =
  'LNURL1DP68GURN8GHJ7MRWW4EXCTNXD9SHG6NPVCHXXMMD9AKXUATJDSKHQCTE8AEK2UMND9HKU0TZXQ'

afterEach(() => {
  delete window.gtag
  vi.unstubAllGlobals()
})

describe('analytics never exports a withdraw-link bearer token', () => {
  it('redacts the path and the LUD-01 lightning fallback', () => {
    expect(
      sanitizePagePath(
        `/w/${TOKEN}`,
        new URLSearchParams(`lightning=${LNURL}&utm=x`)
      )
    ).toBe('/w/[token]?utm=x')
    expect(sanitizePagePath(`/w/${TOKEN}`)).toBe('/w/[token]')
    expect(
      sanitizeUrl(`https://pay.example/w/${TOKEN}?lightning=${LNURL}`)
    ).toBe('https://pay.example/w/[token]')
    expect(sanitizeUrl('not a url')).toBe('')
  })

  it('pins a redacted location while on the link, and a redacted referrer after leaving it', () => {
    const gtag = vi.fn()
    window.gtag = gtag

    window.history.replaceState(null, '', `/w/${TOKEN}?lightning=${LNURL}`)
    pinSanitizedLocation()
    // Navigating away: the next page's referrer is the share URL.
    window.history.replaceState(null, '', '/wallet')
    vi.spyOn(document, 'referrer', 'get').mockReturnValue(
      `${window.location.origin}/w/${TOKEN}?lightning=${LNURL}`
    )
    pinSanitizedLocation()

    const sent = JSON.stringify(gtag.mock.calls)
    expect(sent).not.toContain(TOKEN)
    expect(sent).not.toContain(LNURL)
    expect(gtag.mock.calls[0][1]).toMatchObject({
      page_location: `${window.location.origin}/w/[token]`
    })
    expect(gtag.mock.calls[1][1]).toMatchObject({
      page_location: `${window.location.origin}/wallet`,
      page_referrer: `${window.location.origin}/w/[token]`
    })
  })
})
