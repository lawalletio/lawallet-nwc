import { describe, expect, it } from 'vitest'
import {
  createPinnedLookup,
  fetchDestinationMetadata,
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
    ['::ffff:1.1.1.1', false],
    // NAT64: the well-known prefix is judged by the IPv4 address it carries.
    ['64:ff9b::a9fe:a9fe', true],
    ['64:ff9b::10.0.0.5', true],
    ['64:ff9b::101:101', false],
    ['64:ff9b:1::101:101', true],
    // 6to4 carries the IPv4 address right after the prefix.
    ['2002:a00:5::1', true],
    ['2002:c0a8:101::1', true],
    ['2002:101:101::1', false],
    // Teredo: the server, and the client stored with its bits flipped.
    ['2001:0:a00:5::fefe:fefe', true],
    ['2001:0:101:101::f5ff:fffa', true],
    ['2001:0:101:101::fefe:fefe', false],
    // Site-local and documentation IPv6.
    ['fec0::1', true],
    ['2001:db8::1', true],
    ['3fff::1', true],
    // Ordinary public addresses.
    ['2606:4700:4700::1111', false],
    ['2001:4860:4860::8888', false],
    ['93.184.216.34', false],
    // Ranges a relay or carrier keeps for itself.
    ['192.0.0.5', true],
    ['198.19.255.254', true],
    ['fdaa::3', true],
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
    const lookup = createPinnedLookup({ address: '1.1.1.1', family: 4 })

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
      address: [{ address: '1.1.1.1', family: 4 }],
      family: undefined
    })
  })

  it('returns one address for the classic lookup callback', async () => {
    const lookup = createPinnedLookup({ address: '1.1.1.1', family: 4 })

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
})
