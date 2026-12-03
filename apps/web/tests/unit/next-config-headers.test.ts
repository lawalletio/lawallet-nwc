// @vitest-environment node
import { describe, expect, it } from 'vitest'
import nextConfig from '../../next.config.mjs'

type Rule = { source: string; headers: { key: string; value: string }[] }

// Next applies every matching rule in order; for a repeated key the last
// rule wins. Mirror that to read the effective headers for a path.
async function headersFor(path: string) {
  const rules = (await nextConfig.headers!()) as Rule[]
  const out: Record<string, string> = {}
  for (const rule of rules) {
    const prefix = rule.source.replace(/\/?:path\*$/, '')
    if (path === prefix || path.startsWith(prefix + '/') || prefix === '') {
      for (const h of rule.headers) out[h.key.toLowerCase()] = h.value
    }
  }
  return out
}

describe('next.config security headers', () => {
  it('sends the baseline set on every path', async () => {
    for (const path of ['/', '/wallet', '/api/health']) {
      const h = await headersFor(path)
      expect(h['content-security-policy']).toContain("frame-ancestors 'none'")
      expect(h['content-security-policy']).toContain("object-src 'none'")
      expect(h['x-content-type-options']).toBe('nosniff')
      expect(h['x-frame-options']).toBe('DENY')
      // Left to the platform: would lock LAN self-signed installs out.
      expect(h['strict-transport-security']).toBeUndefined()
    }
    expect(nextConfig.poweredByHeader).toBe(false)
  })

  it('keeps no-referrer on the OAuth consent page', async () => {
    const h = await headersFor('/oauth/authorize')
    expect(h['referrer-policy']).toBe('no-referrer')
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'")
  })
})
