import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    nwcVault: { secret: 'test-vault-secret-minimum-32-characters!!' }
  }))
}))

import { lnurlToHttpUrl } from '@/lib/client/lnurl-scan'
import { getConfig } from '@/lib/config'
import {
  generateToken,
  hashToken,
  isWellFormedToken,
  linkUrls,
  openToken,
  sealToken
} from '@/lib/withdraw-links/token'

describe('withdraw link token', () => {
  it('is 43 base64url chars with a stable sha256 hash', () => {
    const token = generateToken()
    expect(isWellFormedToken(token)).toBe(true)
    expect(isWellFormedToken(`${token}=`)).toBe(false)
    expect(hashToken(token)).toBe(hashToken(token))
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(token)).not.toBe(hashToken(generateToken()))
  })

  it('seals for one link id only', () => {
    const token = generateToken()
    const sealed = sealToken('link-1', token)
    expect(sealed).not.toContain(token)
    expect(openToken('link-1', sealed)).toBe(token)
    expect(() => openToken('link-2', sealed)).toThrow()
  })

  it('builds landing, LNURL and share URLs that point at the token', () => {
    const token = generateToken()
    const urls = linkUrls('https://w.example.com/', token)
    expect(urls.landingUrl).toBe(`https://w.example.com/w/${token}`)
    expect(urls.lnurl).toMatch(/^LNURL1[0-9A-Z]+$/)
    expect(lnurlToHttpUrl(urls.lnurl)).toBe(
      `https://w.example.com/api/withdraw-links/lnurl/${token}`
    )
    expect(urls.shareUrl).toBe(`${urls.landingUrl}?lightning=${urls.lnurl}`)
  })

  it('refuses to seal without a vault secret rather than store it in clear', () => {
    vi.mocked(getConfig).mockReturnValueOnce({ nwcVault: {} } as never)
    expect(() => sealToken('link-1', generateToken())).toThrow(
      'NWC_VAULT_SECRET is not configured'
    )
  })
})
