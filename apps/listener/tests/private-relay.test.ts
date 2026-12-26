import { execFile } from 'node:child_process'
import nodeDns from 'node:dns'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { BlockList, type AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'

type Answer = string[] | 'silent' | 'slow'
const dns = vi.hoisted(() => ({
  resolve: vi.fn<(host: string) => string[] | 'silent' | 'slow'>(),
  cancelled: 0
}))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    private giveUp: (() => void)[] = []
    getServers = () => ['192.0.2.53']
    setServers = () => {}
    private answer(host: string, family: 4 | 6): Promise<string[]> {
      const found: Answer = dns.resolve(host)
      if (found === 'silent') {
        return new Promise((_, reject) =>
          this.giveUp.push(() => reject(new Error('ECANCELLED')))
        )
      }
      if (found === 'slow') {
        return new Promise((resolve, reject) =>
          setTimeout(
            () =>
              family === 4
                ? resolve(['93.184.216.34'])
                : reject(new Error('ENODATA')),
            30
          )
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

import { NWCClient } from '@getalby/sdk'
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

afterEach(async () => {
  // Lets every lookup end, so the next test finds all the places free.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10_000)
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
    'ws://10.0.0.5',
    'wss://192.168.1.1',
    'ws://169.254.169.254',
    'ws://[::1]:7777',
    'ws://[fd00::1]',
    'ws://[::ffff:10.0.0.5]',
    'ws://localhost:7777',
    'ws://relay.localhost'
  ])('refuses %s without a lookup', async relay => {
    await expect(assertPublicRelays(wallet([relay]))).rejects.toThrow(
      'private network'
    )
    expect(dns.resolve).not.toHaveBeenCalled()
  })

  it('refuses a name with one private address among its answers', async () => {
    dns.resolve.mockImplementation(host =>
      host === 'internal.example' ? [PUBLIC, 'fd00::1'] : [PUBLIC]
    )
    await expect(
      assertPublicRelays(wallet(['wss://internal.example/v1']))
    ).rejects.toThrow('NWC relay internal.example is on a private network')
    // The wallet goes on with its other relay.
    await assertPublicRelays(
      wallet(['wss://relay.example', 'wss://internal.example/v1'])
    )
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

  it('accepts a wallet when one of its relays does not resolve', async () => {
    dns.resolve.mockImplementation(host =>
      host === 'gone.example' ? [] : [PUBLIC]
    )
    const relays = ['wss://gone.example', 'wss://relay.example']
    expect(await outcomeOf(assertPublicRelays(wallet(relays)))).toBe('passed')

    dns.resolve.mockReturnValue([])
    resetRelayGuardForTests()
    expect(await outcomeOf(assertPublicRelays(wallet(relays)))).toBe(
      'unresolved'
    )
    // The refusal names the private one, which its owner can do something about.
    dns.resolve.mockImplementation(host =>
      host === 'gone.example' ? [] : ['10.0.0.5']
    )
    expect(await outcomeOf(assertPublicRelays(wallet(relays)))).toBe('private')
  })

  it('uses the last public addresses for ten minutes when DNS stops answering', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue([PUBLIC])
    await resolvePublicRelay('relay.example')

    dns.resolve.mockReturnValue([])
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    await expect(resolvePublicRelay('relay.example')).resolves.toEqual([PUBLIC])
    expect(dns.resolve).toHaveBeenCalledTimes(4) // it did ask again

    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(await outcomeOf(resolvePublicRelay('relay.example'))).toBe(
      'unresolved'
    )
  })

  it('uses them too when no lookup can be made', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue([PUBLIC])
    await resolvePublicRelay('relay.example')
    await vi.advanceTimersByTimeAsync(60_000)

    dns.resolve.mockReturnValue('silent')
    const slow = Array.from({ length: 64 }, (_, i) =>
      outcomeOf(resolvePublicRelay(`slow${i}.test`, `user-${i}`))
    )
    await expect(resolvePublicRelay('relay.example')).resolves.toEqual([PUBLIC])
    expect(await outcomeOf(resolvePublicRelay('new.example'))).toBe('busy')
    await vi.advanceTimersByTimeAsync(2000)
    await Promise.all(slow)
  })

  it('forgets them when the name turns private', async () => {
    vi.useFakeTimers()
    const answer = async (addresses: string[]) => {
      dns.resolve.mockReturnValue(addresses)
      await vi.advanceTimersByTimeAsync(31_000)
      return outcomeOf(resolvePublicRelay('relay.example'))
    }
    expect(await answer([PUBLIC])).toBe('passed')
    expect(await answer(['10.0.0.5'])).toBe('private')
    expect(await answer([])).toBe('unresolved')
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
    const sixth = outcomeOf(assertPublicRelays(wallet(['wss://more.test'])))
    expect(dns.resolve).toHaveBeenCalledTimes(10)
    dns.resolve.mockReturnValue([PUBLIC])
    expect(
      await outcomeOf(assertPublicRelays(wallet(['wss://r.test'], 'user-2')))
    ).toBe('passed')

    await vi.advanceTimersByTimeAsync(2000)
    expect(await first).toBe('unresolved')
    expect(await sixth).toBe('passed') // it took the first place that got free
    expect(dns.cancelled).toBe(5)
    expect(
      await outcomeOf(assertPublicRelays(wallet(['wss://more.test'])))
    ).toBe('passed')
  })

  it('checks many wallets of one owner a few at a time', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('slow')
    const checks = Array.from({ length: 12 }, (_, i) =>
      outcomeOf(assertPublicRelays(wallet([`wss://r${i}.test`])))
    )
    expect(dns.resolve).toHaveBeenCalledTimes(10) // five names, both families
    await vi.advanceTimersByTimeAsync(100)
    expect(await Promise.all(checks)).toEqual(Array(12).fill('passed'))
  })

  it('gives a place back when the name was looked up meanwhile', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('silent')
    const check = (host: string, userId: string) =>
      outcomeOf(assertPublicRelays(wallet([`wss://${host}`], userId)))
    for (let i = 0; i < 5; i++) void check(`slow${i}.test`, 'user-1')
    const waits = check('relay.test', 'user-1')
    // Waiting, so another owner asks by itself.
    dns.resolve.mockReturnValue([PUBLIC])
    expect(await check('relay.test', 'user-2')).toBe('passed')
    await vi.advanceTimersByTimeAsync(2000)
    expect(await waits).toBe('passed')

    dns.resolve.mockClear().mockReturnValue('silent')
    for (let i = 0; i < 5; i++) void check(`again${i}.test`, 'user-1')
    expect(dns.resolve).toHaveBeenCalledTimes(10)
  })

  it('refuses the ones that wait after two seconds, and past 32 at once', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('silent')
    const outcomes: (string | undefined)[] = []
    for (let i = 0; i < 38; i++) {
      const check = assertPublicRelays(wallet([`wss://slow${i}.test`]))
      void outcomeOf(check).then(outcome => outcomes.push(outcome))
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(outcomes).toEqual(['busy'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(outcomes).toHaveLength(38)
    await vi.advanceTimersByTimeAsync(2000)

    // Every place is free again.
    dns.resolve.mockClear()
    for (let i = 0; i < 6; i++) {
      void outcomeOf(assertPublicRelays(wallet([`wss://again${i}.test`])))
    }
    expect(dns.resolve).toHaveBeenCalledTimes(10)
  })

  it('leaves room to check wallets when many sockets redial at once', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue([PUBLIC])
    await resolvePublicRelay('relay.example')
    await vi.advanceTimersByTimeAsync(60_000)

    dns.resolve.mockReturnValue('silent')
    const redials = Array.from({ length: 70 }, (_, i) =>
      outcomeOf(resolvePublicRelay(`slow${i}.test`))
    )
    // One more redial goes on with the addresses its relay had.
    await expect(resolvePublicRelay('relay.example')).resolves.toEqual([PUBLIC])

    dns.resolve.mockReturnValue([PUBLIC])
    for (const owner of ['user-1', null]) {
      const check = assertPublicRelays(wallet([`wss://${owner}.test`], owner))
      expect(await outcomeOf(check)).toBe('passed')
    }

    await vi.advanceTimersByTimeAsync(2000)
    const outcomes = await Promise.all(redials)
    expect(outcomes.filter(outcome => outcome === 'unresolved')).toHaveLength(
      32
    )
    // Their places are free again.
    expect(await outcomeOf(resolvePublicRelay('new.test'))).toBe('passed')
  })

  it('has at most 64 lookups out at once', async () => {
    vi.useFakeTimers()
    dns.resolve.mockReturnValue('silent')
    const checks = Array.from({ length: 70 }, (_, i) =>
      outcomeOf(resolvePublicRelay(`slow${i}.test`, `user-${i}`))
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

/** Makes the system resolver answer loopback, whatever the name. */
const systemResolvesToLoopback = () =>
  vi
    .spyOn(nodeDns, 'lookup')
    .mockImplementation(((
      _host: string,
      options: { all?: boolean },
      done: (...args: unknown[]) => void
    ) =>
      options.all
        ? done(null, [{ address: '127.0.0.1', family: 4 }])
        : done(null, '127.0.0.1', 4)) as never)

/**
 * Real sockets against a server on loopback, which is also where the system
 * resolver leads: a socket that resolves the name by itself does reach it.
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
  beforeEach(() => {
    systemResolvesToLoopback()
  })
  afterEach(() => {
    upgrades = 0
  })

  const dial = async (host: string, webSocket?: RelaySocket) => {
    const pool = new ClientRelayPool(new SharedRelayHub(100, webSocket))
    await pool.ensureRelay(`ws://${host}:${port}`).catch(() => undefined)
    pool.close()
  }

  it('reach the server without the guard (it is live)', async () => {
    await dial('relay.example')
    expect(upgrades).toBe(1)
  })

  it('connect to the address the guard returned, not to one of their own', async () => {
    vi.spyOn(BlockList.prototype, 'check').mockReturnValue(false)
    dns.resolve.mockReturnValue(['127.0.0.1'])
    vi.mocked(nodeDns.lookup).mockImplementation(((
      _host: string,
      _options: object,
      done: (error: Error) => void
    ) => done(new Error('ENOTFOUND'))) as never)
    await dial('relay.example', PublicOnlyWebSocket)
    expect(upgrades).toBe(1)
  })

  it('never reach a name that turned private after the check', async () => {
    dns.resolve.mockReturnValue([PUBLIC])
    await assertPublicRelays(wallet([`ws://relay.example:${port}`]))
    resetRelayGuardForTests() // the 30 s a passed check is reused are over

    dns.resolve.mockReturnValue(['127.0.0.1'])
    await dial('relay.example', PublicOnlyWebSocket)
    expect(dns.resolve).toHaveBeenLastCalledWith('relay.example')
    expect(upgrades).toBe(0)
  })

  it('go to the last public address, however old, when DNS does not answer', async () => {
    const isBlocked = vi
      .spyOn(BlockList.prototype, 'check')
      .mockReturnValue(false)
    dns.resolve.mockReturnValue(['127.0.0.1'])
    await resolvePublicRelay('relay.example')
    const day = 24 * 60 * 60_000
    const start = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(start + day)

    dns.resolve.mockReturnValue([])
    await dial('relay.example', PublicOnlyWebSocket)
    expect(upgrades).toBe(1)

    // Not after an answer that was private.
    isBlocked.mockRestore()
    now.mockReturnValue(start + 2 * day)
    dns.resolve.mockReturnValue(['127.0.0.1'])
    await dial('relay.example', PublicOnlyWebSocket)
    dns.resolve.mockReturnValue([])
    await dial('relay.example', PublicOnlyWebSocket)
    expect(upgrades).toBe(1)
  })

  it('never reach a literal private address', async () => {
    await dial('127.0.0.1', PublicOnlyWebSocket)
    expect(upgrades).toBe(0)
  })

  it('never go through a proxy from the environment', async () => {
    let proxied = 0
    const proxy = createServer()
    for (const event of ['connect', 'upgrade', 'request']) {
      proxy.on(event, (req: IncomingMessage) => {
        proxied++
        req.socket.destroy()
      })
    }
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`

    // Node reads these variables at start, so this needs a process of its own.
    const guard = new URL('../src/nwc/private-relay.ts', import.meta.url).href
    const dial = `
      const { PublicOnlyWebSocket } = await import(${JSON.stringify(guard)})
      const socket = new PublicOnlyWebSocket('ws://relay.localhost:8099')
      await new Promise(done => { socket.onerror = done; setTimeout(done, 3000) })
      console.log('dialled')
      process.exit(0)`
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        '--input-type=module',
        '-e',
        dial
      ],
      {
        env: {
          PATH: process.env.PATH,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: address,
          HTTPS_PROXY: address
        }
      }
    )
    await new Promise(resolve => proxy.close(resolve))
    expect(stdout).toContain('dialled')
    expect(proxied).toBe(0)
  }, 15_000)

  it('are opened by the shared pool for a client of the installed SDK', () => {
    const client = new NWCClient({
      nostrWalletConnectUrl: wallet(['wss://relay.example']).connectionString
    }) as unknown as { pool: unknown }
    new SharedRelayHub(100, PublicOnlyWebSocket).adopt(client)
    expect(client.pool).toBeInstanceOf(ClientRelayPool)
  })
})
