// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { bech32m } from 'bech32'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ isTest: true, isDevelopment: false }))
}))
vi.mock('@/lib/settings', () => ({ getSettings: vi.fn() }))
vi.mock('@/lib/public-url', () => ({
  resolveAddressDomain: vi.fn(async () => 'example.com:3000')
}))
vi.mock('@/lib/integrations/dns-provider', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/lib/integrations/dns-provider')>()
  const provider = { setTxt: vi.fn(), deleteTxt: vi.fn(), test: vi.fn() }
  return {
    provider,
    quotedTxt: actual.quotedTxt,
    cloudflareDns: vi.fn(() => provider),
    vercelDns: vi.fn(() => provider)
  }
})

import {
  bip353Name,
  bip353Value,
  getActiveDnsProvider,
  parseBolt12Offer,
  parseSilentPaymentAddress,
  unpublishBip353,
  writeBip353Record
} from '@/lib/silent-payments'
import { quotedTxt } from '@/lib/integrations/dns-provider'
import { getSettings } from '@/lib/settings'
import * as dns from '@/lib/integrations/dns-provider'

const provider = (dns as unknown as { provider: dns.DnsProvider }).provider

// BIP-352 test vector (simple send, receiving address).
// BOLT12 spec test vector (minimal offer).
const OFFER =
  'lno1pgx9getnwss8vetrw3hhyuckyypwa3eyt44h6txtxquqh7lz5djge4afgfjn7k4rgrkuag0jsd5xvxg'
const SP =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv'

describe('parseSilentPaymentAddress', () => {
  it('accepts a BIP-352 address and normalizes case/whitespace', () => {
    expect(parseSilentPaymentAddress(`  ${SP.toUpperCase()} `)).toBe(SP)
  })

  it.each([
    ['bad checksum', SP.slice(0, -1) + (SP.endsWith('q') ? 'p' : 'q')],
    ['wrong prefix', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'],
    ['garbage', 'sp1notanaddress'],
    [
      'bech32m with another prefix',
      bech32m.encode('bc', [0, ...bech32m.toWords(new Uint8Array(66))], 1023)
    ],
    [
      'unknown version',
      bech32m.encode('sp', [1, ...bech32m.toWords(new Uint8Array(66))], 1023)
    ],
    [
      'wrong payload length',
      bech32m.encode('sp', [0, ...bech32m.toWords(new Uint8Array(33))], 1023)
    ]
  ])('rejects %s', (_, input) => {
    expect(() => parseSilentPaymentAddress(input)).toThrow(
      /Not a valid silent payment address/
    )
  })
})

describe('BIP-353 record', () => {
  it('builds the name and the BIP-321 value', () => {
    expect(bip353Name('alice', 'example.com')).toBe(
      'alice.user._bitcoin-payment.example.com'
    )
    expect(bip353Value({ sp: SP })).toBe(`bitcoin:?sp=${SP}`)
    expect(bip353Value({ lno: OFFER })).toBe(`bitcoin:?lno=${OFFER}`)
    expect(bip353Value({ sp: SP, lno: OFFER })).toBe(
      `bitcoin:?sp=${SP}&lno=${OFFER}`
    )
    expect(bip353Value({ sp: null, lno: null })).toBeNull()
  })

  it('splits long TXT content into quoted 255-char strings', () => {
    const value = 'a'.repeat(300)
    expect(quotedTxt(value)).toBe(`"${'a'.repeat(255)}" "${'a'.repeat(45)}"`)
    expect(quotedTxt('short')).toBe('"short"')
  })
})

describe('parseBolt12Offer', () => {
  it('accepts an offer, joining + splits and lowercasing', () => {
    expect(parseBolt12Offer(OFFER)).toBe(OFFER)
    expect(
      parseBolt12Offer(
        `${OFFER.slice(0, 20).toUpperCase()}+ \n${OFFER.slice(20).toUpperCase()}`
      )
    ).toBe(OFFER)
  })

  it.each([
    ['an invoice', 'lnbc10u1pjexample'],
    ['an invoice request', 'lnr1qqsexample0000000000000000'],
    ['non-bech32 chars', 'lno1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    ['too short', 'lno1qqqq']
  ])('rejects %s', (_, input) => {
    expect(() => parseBolt12Offer(input)).toThrow(/Not a valid BOLT12 offer/)
  })
})

describe('getActiveDnsProvider', () => {
  const ready = {
    silent_payments_enabled: 'true',
    silent_payments_dns_provider: 'vercel_dns',
    vercel_dns_enabled: 'true',
    vercel_dns_token: 'tok'
  }

  it('is null while the feature is off', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      silent_payments_enabled: 'false'
    })
    expect(await getActiveDnsProvider()).toBeNull()
  })

  it('is null when the provider is not a DNS integration', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      silent_payments_dns_provider: 'wapu'
    })
    expect(await getActiveDnsProvider()).toBeNull()
  })

  it('is null when the integration is disabled', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      vercel_dns_enabled: 'false'
    })
    expect(await getActiveDnsProvider()).toBeNull()
  })

  it('builds Vercel with the instance domain (port stripped) as the zone', async () => {
    vi.mocked(getSettings).mockResolvedValue(ready)
    expect(await getActiveDnsProvider()).toBe(provider)
    expect(dns.vercelDns).toHaveBeenCalledWith({
      token: 'tok',
      teamId: undefined,
      zone: 'example.com'
    })
  })

  it('builds Cloudflare from its zone id', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      silent_payments_enabled: 'true',
      silent_payments_dns_provider: 'cloudflare_dns',
      cloudflare_dns_enabled: 'true',
      cloudflare_dns_token: 'tok',
      cloudflare_dns_zone_id: 'z1'
    })
    expect(await getActiveDnsProvider()).toBe(provider)
    expect(dns.cloudflareDns).toHaveBeenCalledWith({
      token: 'tok',
      zoneId: 'z1'
    })
  })
})

describe('writeBip353Record', () => {
  const ready = {
    silent_payments_dns_provider: 'vercel_dns',
    vercel_dns_enabled: 'true',
    vercel_dns_token: 'tok'
  }
  const NAME = 'alice.user._bitcoin-payment.example.com'

  it('writes the combined record, and deletes it when empty', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      silent_payments_enabled: 'true'
    })
    await writeBip353Record(
      'alice',
      { sp: SP, lno: OFFER },
      'silent_payments_enabled'
    )
    expect(provider.setTxt).toHaveBeenCalledWith(
      NAME,
      `bitcoin:?sp=${SP}&lno=${OFFER}`
    )
    await unpublishBip353('alice')
    expect(provider.deleteTxt).toHaveBeenCalledWith(NAME)
  })

  it('gates a set on its own feature flag', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      silent_payments_enabled: 'true'
    })
    await expect(
      writeBip353Record('alice', { lno: OFFER }, 'bolt12_offers_enabled')
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'BOLT12 offers are not enabled on this server'
    })
  })

  it('allows removals while either feature is on', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      ...ready,
      bolt12_offers_enabled: 'true'
    })
    await writeBip353Record('alice', { lno: OFFER })
    expect(provider.setTxt).toHaveBeenCalledWith(NAME, `bitcoin:?lno=${OFFER}`)
  })

  it('throws 409 when both features are off', async () => {
    vi.mocked(getSettings).mockResolvedValue(ready)
    await expect(unpublishBip353('alice')).rejects.toMatchObject({
      statusCode: 409
    })
  })
})
