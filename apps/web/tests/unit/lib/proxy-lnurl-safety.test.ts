import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint: async () => ({
    host: 'this-instance.example',
    url: 'https://this-instance.example'
  }),
  resolveApiUrl: async () => 'https://this-instance.example',
  resolveAddressDomain: async () => 'this-instance.example'
}))

import {
  createPinnedLookup,
  fetchDestinationMetadata,
  isEncoded,
  isPrivateNetworkAddress
} from '@/lib/proxy/lnurl'

describe('proxy LNURL network safety', () => {
  it('classifies private, link-local, carrier, and mapped addresses', () => {
    expect(isPrivateNetworkAddress('127.0.0.1')).toBe(true)
    expect(isPrivateNetworkAddress('10.2.3.4')).toBe(true)
    expect(isPrivateNetworkAddress('100.64.1.2')).toBe(true)
    expect(isPrivateNetworkAddress('169.254.1.2')).toBe(true)
    expect(isPrivateNetworkAddress('::1')).toBe(true)
    expect(isPrivateNetworkAddress('::ffff:192.168.1.2')).toBe(true)
    expect(isPrivateNetworkAddress('1.1.1.1')).toBe(false)
  })

  it.each([
    // Reserved and documentation IPv4 ranges.
    ['240.0.0.1', true],
    ['255.255.255.255', true],
    ['192.0.2.10', true],
    ['198.51.100.10', true],
    ['203.0.113.10', true],
    // IPv4 written inside IPv6: compatible, mapped (dotted and hex).
    ['::127.0.0.1', true],
    ['::7f00:1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:10.0.0.5', true],
    // Mapped is refused whole: no resolver answers a name with it.
    ['::ffff:1.1.1.1', true],
    ['::ffff:0:7f00:1', true],
    // NAT64: the well-known prefix is judged by the IPv4 address it carries.
    ['64:ff9b::a9fe:a9fe', true],
    ['64:ff9b::10.0.0.5', true],
    ['64:ff9b::101:101', false],
    ['64:ff9b:1::101:101', true],
    ['64:ff9b:2::101:101', true],
    // 6to4 carries the IPv4 address right after the prefix.
    ['2002:a00:5::1', true],
    ['2002:c0a8:101::1', true],
    ['2002:101:101::1', false],
    // Teredo: the server, and the client stored with its bits flipped.
    ['2001:0:a00:5::fefe:fefe', true],
    ['2001:0:101:101::f5ff:fffa', true],
    ['2001:0:101:101::fefe:fefe', false],
    // ISATAP: the interface id carries it, under any prefix.
    ['::5efe:10.0.0.5', true],
    ['2606:4700::5efe:10.0.0.5', true],
    ['2606:4700::200:5efe:10.0.0.5', true],
    ['2606:4700::5efe:1.1.1.1', false],
    // Site-local and documentation IPv6.
    ['fec0::1', true],
    ['2001:db8::1', true],
    ['3fff::1', true],
    // Ordinary public addresses.
    ['2606:4700:4700::1111', false],
    ['2001:4860:4860::8888', false],
    ['93.184.216.34', false],
    // One address per remaining IPv4 range.
    ['0.1.2.3', true],
    ['10.2.3.4', true],
    ['100.64.1.2', true],
    ['127.0.0.2', true],
    ['168.63.129.16', true],
    ['168.63.129.17', false],
    ['169.254.1.2', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['172.32.0.1', false],
    ['192.0.0.5', true],
    ['192.88.99.1', true],
    ['192.168.1.2', true],
    ['198.19.255.254', true],
    ['224.0.0.1', true],
    // IPv6 outside global unicast, special use or simply unassigned.
    ['::', true],
    ['::1', true],
    ['1::1', true],
    ['100::1', true],
    ['200::1', true],
    ['4000::1', true],
    ['5f00::1', true],
    ['fc00::1', true],
    ['fdaa::3', true],
    ['fe80::1', true],
    ['fe80::1%en0', true],
    ['ff02::1', true],
    // Special blocks inside global unicast.
    ['2001:2::1', true],
    ['2001:10::1', true],
    ['2001:20::1', true],
    // Anything that is not an address is refused, not waved through.
    ['not-an-address', true],
    ['', true]
  ])('classifies %s as private: %s', (address, expected) => {
    expect(isPrivateNetworkAddress(address)).toBe(expected)
  })

  it('rejects a same-instance target before resolving DNS', async () => {
    await expect(
      fetchDestinationMetadata('alice@lawallet.example', {
        blockedHosts: ['lawallet.example']
      })
    ).rejects.toThrow(/this LaWallet instance/)
  })

  it('returns an address array when Node requests all lookup results', async () => {
    const lookup = createPinnedLookup([
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700::1', family: 6 }
    ])

    const result = await new Promise<{
      address: string | Array<{ address: string; family: number }>
      family?: number
    }>((resolve, reject) => {
      lookup('destination.example', { all: true }, (error, address, family) => {
        if (error) reject(error)
        else resolve({ address, family })
      })
    })

    expect(result).toEqual({
      address: [
        { address: '1.1.1.1', family: 4 },
        { address: '2606:4700::1', family: 6 }
      ],
      family: undefined
    })
  })

  it('returns one address for the classic lookup callback', async () => {
    const lookup = createPinnedLookup([{ address: '1.1.1.1', family: 4 }])

    const result = await new Promise<{
      address: string | Array<{ address: string; family: number }>
      family?: number
    }>((resolve, reject) => {
      lookup('destination.example', {}, (error, address, family) => {
        if (error) reject(error)
        else resolve({ address, family })
      })
    })

    expect(result).toEqual({ address: '1.1.1.1', family: 4 })
  })

  it('tries four addresses at most', async () => {
    const addresses = [1, 2, 3, 4, 5].map(n => ({
      address: `1.1.1.${n}`,
      family: 4 as const
    }))
    const given = vi.fn()
    createPinnedLookup(addresses)('destination.example', { all: true }, given)
    expect(given).toHaveBeenCalledWith(null, addresses.slice(0, 4))
  })

  it.each([
    ['gzip', true],
    ['x-gzip', true],
    ['BR', true],
    ['identity, zstd', true],
    // A plain body with a wrong label.
    ['utf-8', false],
    ['base64', false],
    ['aws-chunked', false],
    ['none', false],
    ['identity', false],
    [undefined, false]
  ])('content-encoding %s means a compressed body: %s', (value, encoded) => {
    expect(isEncoded({ 'content-encoding': value })).toBe(encoded)
  })
})
