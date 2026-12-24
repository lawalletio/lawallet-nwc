import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { BlockList, type AddressInfo } from 'node:net'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi
} from 'vitest'

type Answer = string[] | 'silent'
const dns = vi.hoisted(() => ({
  resolve: vi.fn<(host: string) => string[] | 'silent'>(),
  cancelled: 0
}))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    private giveUp: (() => void)[] = []
    private answer(host: string, family: 4 | 6): Promise<string[]> {
      const found: Answer = dns.resolve(host)
      if (found === 'silent') {
        return new Promise((_, reject) =>
          this.giveUp.push(() => reject(new Error('ECANCELLED')))
        )
      }
      const own = found.filter(ip => ip.includes(':') === (family === 6))
      return own.length
        ? Promise.resolve(own)
        : Promise.reject(new Error('ENODATA'))
    }
    resolve4 = (host: string) => this.answer(host, 4)
    resolve6 = (host: string) => this.answer(host, 6)
    cancel() {
      dns.cancelled++
      for (const reject of this.giveUp) reject()
    }
  }
}))

import {
  assertPublicRelays,
  isPrivateNetworkAddress,
  PublicOnlyWebSocket,
  resetRelayGuardForTests,
  resolvePublicRelay
} from '../src/nwc/private-relay'
import {
  ClientRelayPool,
  SharedRelayHub,
  type RelaySocket
} from '../src/nwc/shared-relays'

const PUBLIC = '93.184.216.34'

const wallet = (relays: string[], userId: string | null = 'user-1') => ({
  userId,
  connectionString: `nostr+walletconnect://${'a'.repeat(64)}?${relays
    .map(relay => `relay=${encodeURIComponent(relay)}`)
    .join('&')}&secret=${'b'.repeat(64)}`
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  dns.resolve.mockReset()
  dns.cancelled = 0
  resetRelayGuardForTests()
})

const outcomeOf = (check: Promise<unknown>) =>
  check.then(
    () => 'passed',
    (error: { reason?: string }) => error.reason
  )

describe('assertPublicRelays', () => {
  it.each([
    'ws://127.0.0.1:7777',
    'ws://10.0.0.5/admin?reboot=1',
    'wss://192.168.1.1',
    'ws://169.254.169.254/latest/meta-data',
    'ws://[::1]:7777',
    'ws://[fd00::1]',
    'ws://[::ffff:10.0.0.5]'
  ])('refuses the literal private address %s', async relay => {
    await expect(assertPublicRelays(wallet([relay]))).rejects.toThrow(
      'private network'
    )
    expect(dns.resolve).not.toHaveBeenCalled()
  })

  it('refuses a name with one private address among its answers, on any relay', async () => {
    dns.resolve.mockImplementation(host =>
      host === 'internal.example' ? [PUBLIC, 'fd00::1'] : [PUBLIC]
    )
    await expect(
      assertPublicRelays(
        wallet(['wss://relay.example', 'wss://internal.example/v1'])
      )
    ).rejects.toThrow('NWC relay internal.example is on a private network')
  })

  it('accepts public relays, and leaves a bad URL to the SDK', async () => {
    dns.resolve.mockReturnValue([PUBLIC])
    await assertPublicRelays(wallet(['wss://relay.example']))
    await assertPublicRelays({ connectionString: 'not a url', userId: null })
  })

  it('refuses a name without an answer, and asks again the next time', async () => {
    dns.resolve.mockReturnValue([])
    const again = () => outcomeOf(assertPublicRelays(wallet(['wss://r.test'])))
    expect(await again()).toBe('unresolved')

    dns.resolve.mockReturnValue(['10.0.0.5'])
    expect(await again()).toBe('private')

    dns.resolve.mockReturnValue([PUBLIC])
    expect(await again()).toBe('passed')
  })

  it('refuses more than five relay hosts without a lookup', async () => {
    const relays = Array.from({ length: 6 }, (_, i) => `wss://many${i}.test`)
    await expect(assertPublicRelays(wallet(relays))).rejects.toThrow(
      'more than 5 relays'
    )
    expect(dns.resolve).not.toHaveBeenCalled()
  })

  it('cancels a slow lookup after two seconds and frees its place', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('silent')
    const slow = Array.from({ length: 5 }, (_, i) => `wss://slow${i}.test`)
    const first = outcomeOf(assertPublicRelays(wallet(slow)))

    // One owner holds five places at most; another owner is not affected.
    expect(
      await outcomeOf(assertPublicRelays(wallet(['wss://more.test'])))
    ).toBe('busy')
    dns.resolve.mockReturnValue([PUBLIC])
    expect(
      await outcomeOf(assertPublicRelays(wallet(['wss://r.test'], 'user-2')))
    ).toBe('passed')

    await vi.advanceTimersByTimeAsync(2000)
    expect(await first).toBe('unresolved')
    expect(dns.cancelled).toBe(5)
    expect(
      await outcomeOf(assertPublicRelays(wallet(['wss://more.test'])))
    ).toBe('passed')
  })

  it('has at most 64 lookups out at once', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('silent')
    const checks = Array.from({ length: 70 }, (_, i) =>
      outcomeOf(resolvePublicRelay(`slow${i}.test`))
    )
    await vi.advanceTimersByTimeAsync(2000)
    const outcomes = await Promise.all(checks)
    expect(outcomes.filter(outcome => outcome === 'unresolved')).toHaveLength(
      64
    )
    expect(outcomes.filter(outcome => outcome === 'busy')).toHaveLength(6)
  })
})

describe('isPrivateNetworkAddress', () => {
  it.each([
    '240.0.0.1',
    '255.255.255.255',
    '64:ff9b::a00:5', // NAT64 to 10.0.0.5
    '2002:a00:5::1', // 6to4 to 10.0.0.5
    '2001:0:a00:5::1', // Teredo server 10.0.0.5
    '::a00:5',
    'fec0::1',
    'fe80::1%en0'
  ])('refuses %s', address => {
    expect(isPrivateNetworkAddress(address)).toBe(true)
  })

  it.each([PUBLIC, '2606:4700::1111', '64:ff9b::5db8:d822'])(
    'accepts %s',
    address => {
      expect(isPrivateNetworkAddress(address)).toBe(false)
    }
  )

  it('refuses every range the web app refuses', () => {
    const web = readFileSync(
      new URL('../../web/lib/proxy/lnurl.ts', import.meta.url),
      'utf8'
    )
    const ranges = [...web.matchAll(/\['([0-9a-f:.]+)', \d+\]/g)].map(m => m[1])
    expect(ranges.length).toBeGreaterThan(10)
    expect(ranges.filter(first => !isPrivateNetworkAddress(first))).toEqual([])
  })
})

/**
 * Real sockets against a server on loopback. `localhost` on purpose: the
 * system resolver answers 127.0.0.1, so a socket that resolves the name by
 * itself does reach the server.
 */
describe('relay sockets', () => {
  let server: Server
  let port: number
  let upgrades = 0

  beforeAll(async () => {
    server = createServer()
    server.on('upgrade', (_req, socket) => {
      upgrades++
      socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => new Promise(resolve => server.close(resolve)))
  afterEach(() => {
    upgrades = 0
  })

  const dial = async (host: string, webSocket?: RelaySocket) => {
    const pool = new ClientRelayPool(new SharedRelayHub(100, webSocket))
    await pool.ensureRelay(`ws://${host}:${port}`).catch(() => undefined)
    pool.close()
  }

  it('reach the server without the guard (it is live)', async () => {
    await dial('localhost')
    expect(upgrades).toBe(1)
  })

  it('connect to the address the guard returned, not to one of their own', async () => {
    vi.spyOn(BlockList.prototype, 'check').mockReturnValue(false)
    dns.resolve.mockReturnValue(['127.0.0.1'])
    // Exists in no DNS: only the guard's answer can lead anywhere.
    await dial('relay.invalid', PublicOnlyWebSocket)
    expect(upgrades).toBe(1)
  })

  it('never reach a name that turned private after the check', async () => {
    dns.resolve.mockReturnValue([PUBLIC])
    await assertPublicRelays(wallet([`ws://localhost:${port}`]))
    resetRelayGuardForTests() // the 30 s a passed check is reused are over

    dns.resolve.mockReturnValue(['127.0.0.1'])
    await dial('localhost', PublicOnlyWebSocket)
    expect(dns.resolve).toHaveBeenLastCalledWith('localhost')
    expect(upgrades).toBe(0)
  })

  it('never reach a literal private address', async () => {
    await dial('127.0.0.1', PublicOnlyWebSocket)
    expect(upgrades).toBe(0)
  })
})
