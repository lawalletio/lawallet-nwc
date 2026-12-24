import { describe, expect, it } from 'vitest'
import { resolveEndpointValue } from '@/components/admin/settings/infrastructure-tab'

// The suggestion behind an unset endpoint (placeholder, wizard start value) —
// see resolveEndpointValue. The field itself shows the stored value only.
describe('resolveEndpointValue', () => {
  it('keeps a stored endpoint verbatim', () => {
    expect(resolveEndpointValue('https://app.example.com', 'example.com')).toBe(
      'https://app.example.com'
    )
  })

  it('falls back to the configured domain when the endpoint is unset', () => {
    expect(resolveEndpointValue('', 'Example.com')).toBe('https://example.com')
  })

  it('suggests PUBLIC_URL before the domain, but never over a stored endpoint', () => {
    const publicUrl = 'https://app.example.com'
    expect(resolveEndpointValue('', 'example.com', publicUrl)).toBe(publicUrl)
    expect(
      resolveEndpointValue('https://set.example.com', 'example.com', publicUrl)
    ).toBe('https://set.example.com')
  })

  it('treats a whitespace-only endpoint as unset', () => {
    expect(resolveEndpointValue('   ', 'example.com')).toBe(
      'https://example.com'
    )
  })

  it('falls back to the current origin when no domain is configured', () => {
    expect(resolveEndpointValue('', '')).toBe(window.location.origin)
    expect(resolveEndpointValue()).toBe(window.location.origin)
  })
})
