// @vitest-environment node
import nodeDns from 'node:dns'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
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

/**
 * The guard with the real SDK, the real nostr-tools relay and Node's real
 * WebSocket: only DNS is replaced. `pinRelaySockets` relies on how the SDK
 * builds its pool, so an upgrade that breaks it has to fail here.
 */
const dns = vi.hoisted(() => ({ answers: [] as string[][], asked: 0 }))
vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  class Resolver {
    async resolve4() {
      const answer = dns.answers[Math.min(dns.asked, dns.answers.length - 1)]
      dns.asked++
      if (!answer?.length) throw new Error('SERVFAIL')
      return answer
    }
    async resolve6(): Promise<string[]> {
      throw new Error('ENODATA')
    }
    getServers = () => ['192.0.2.53']
    setServers = () => {}
    cancel() {}
  }
  return { ...actual, Resolver, default: { ...actual, Resolver } }
})

// Lets one test call the loopback server public, to see where a socket lands.
const classifier = vi.hoisted(() => ({ loopbackIsPublic: false }))
vi.mock('@/lib/proxy/lnurl', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/proxy/lnurl')>()
  return {
    ...actual,
    isPrivateNetworkAddress: (address: string) =>
      !(classifier.loopbackIsPublic && address === '127.0.0.1') &&
      actual.isPrivateNetworkAddress(address)
  }
})

import { server as msw } from '@/tests/mocks/server'
import {
  closeAllServerNwcClients,
  getServerNwcClient
} from '@/lib/wallet/drivers/nwc-client-cache'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import {
  publishToPublicRelays,
  resetRelayGuardForTests
} from '@/lib/wallet/relay-guard'

const SECRET = '1'.repeat(64)
const PUBKEY = 'a'.repeat(64)

let server: Server
let port: number
let upgrades = 0

beforeAll(async () => {
  // MSW swaps the global WebSocket for its own; this file needs the real one.
  msw.close()
  server = createServer()
  server.on('upgrade', (_req, socket) => {
    upgrades++
    socket.destroy()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
  msw.listen() // setup.node.ts closes it again
})

beforeEach(() => {
  vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'false')
  systemResolvesToLoopback()
})
afterEach(() => {
  vi.restoreAllMocks()
  closeAllServerNwcClients()
  resetRelayGuardForTests()
  vi.unstubAllEnvs()
  dns.answers = []
  dns.asked = 0
  upgrades = 0
  classifier.loopbackIsPublic = false
})

const connection = (host: string) =>
  `nostr+walletconnect://${PUBKEY}?relay=${encodeURIComponent(`ws://${host}:${port}`)}&secret=${SECRET}`

type Client = Awaited<ReturnType<typeof getServerNwcClient>>
const dial = (client: Client, host: string) =>
  (
    client as unknown as {
      pool: { ensureRelay(url: string): Promise<unknown> }
    }
  ).pool
    .ensureRelay(`ws://${host}:${port}`)
    .catch(() => undefined)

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

// The system resolver leads to the server, so a socket that resolves the name
// by itself does reach it.
describe('relay sockets of the real SDK client', () => {
  it('reach the server when private relays are allowed (it is live)', async () => {
    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'true')
    await dial(
      await getServerNwcClient(connection('relay.example')),
      'relay.example'
    )
    expect(upgrades).toBe(1)
  })

  it('connect to the address the guard returned, not to one of their own', async () => {
    classifier.loopbackIsPublic = true
    dns.answers = [['127.0.0.1']]
    vi.mocked(nodeDns.lookup).mockImplementation(((
      _host: string,
      _options: object,
      done: (error: Error) => void
    ) => done(new Error('ENOTFOUND'))) as never)
    await dial(
      await getServerNwcClient(connection('relay.example')),
      'relay.example'
    )
    expect(upgrades).toBe(1)
  })

  it('never reach a name that turns private after the check', async () => {
    dns.answers = [['93.184.216.34'], ['127.0.0.1']]
    const client = await getServerNwcClient(connection('relay.example'))
    resetRelayGuardForTests() // the 30 s a passed check is reused are over
    await dial(client, 'relay.example')

    expect(dns.asked).toBe(2) // the socket asked again
    expect(upgrades).toBe(0)
  })

  it('go to the last public address, however old, when DNS does not answer', async () => {
    classifier.loopbackIsPublic = true
    dns.answers = [['127.0.0.1'], []]
    const client = await getServerNwcClient(connection('relay.example'))
    const later = Date.now() + 24 * 60 * 60_000
    vi.spyOn(Date, 'now').mockReturnValue(later)

    await dial(client, 'relay.example')
    expect(dns.asked).toBe(2)
    expect(upgrades).toBe(1)
    // The check before a wallet is used does not go by an answer that old.
    await expect(
      getServerNwcClient(connection('relay.example'))
    ).rejects.toMatchObject({ reason: 'unresolved' })
  })

  it('refuse the private relay of a wallet that has a public one too', async () => {
    dns.answers = [['93.184.216.34']]
    const url = `${connection('relay.example')}&relay=${encodeURIComponent(`ws://127.0.0.1:${port}`)}`
    await dial(await getServerNwcClient(url), '127.0.0.1')
    expect(upgrades).toBe(0)
  })

  it('never carry an event to a private relay somebody named', async () => {
    dns.answers = [['127.0.0.1']]
    const event = finalizeEvent(
      { kind: 1, created_at: 1_700_000_000, content: '', tags: [] },
      generateSecretKey()
    )
    const publish = () =>
      publishToPublicRelays(
        [`ws://127.0.0.1:${port}`, `ws://relay.example:${port}`],
        event,
        5000,
        'timed out'
      )
    await expect(publish()).rejects.toThrow('All promises were rejected')
    expect(upgrades).toBe(0)

    vi.stubEnv('NWC_ALLOW_PRIVATE_RELAYS', 'true')
    await expect(publish()).rejects.toThrow()
    expect(upgrades).toBe(2) // it is live
  })

  it('refuse a name whose first lookup fails and whose second is private', async () => {
    dns.answers = [[], ['127.0.0.1']]
    await expect(
      getServerNwcClient(connection('relay.example'))
    ).rejects.toMatchObject({ reason: 'unresolved' })
    await expect(
      getServerNwcClient(connection('relay.example'))
    ).rejects.toMatchObject({ reason: 'private' })
    expect(upgrades).toBe(0)
  })

  it('close a cached client whose relay is private now', async () => {
    dns.answers = [['93.184.216.34'], ['127.0.0.1']]
    const client = await getServerNwcClient(connection('relay.example'))
    const close = vi.spyOn(client, 'close')
    resetRelayGuardForTests()

    await expect(
      getServerNwcClient(connection('relay.example'))
    ).rejects.toMatchObject({ reason: 'private' })
    expect(close).toHaveBeenCalledOnce()
  })
})
