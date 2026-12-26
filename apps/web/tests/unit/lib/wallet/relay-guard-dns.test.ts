// @vitest-environment node
import { createSocket, type Socket } from 'node:dgram'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The real resolver against nameservers on loopback: how it moves from one
 * nameserver to the next is its own behaviour, not something to fake.
 */
const dns = vi.hoisted(() => ({ servers: [] as string[] }))
vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  class Resolver extends actual.Resolver {
    constructor(options?: ConstructorParameters<typeof actual.Resolver>[0]) {
      super(options)
      this.setServers(dns.servers)
    }
  }
  return { ...actual, Resolver }
})

import {
  resetRelayGuardForTests,
  resolvePublicRelay
} from '@/lib/wallet/relay-guard'

const PUBLIC = '93.184.216.34'
const RCODE = { SERVFAIL: 2, REFUSED: 5 }
type Behaviour = 'silent' | 'answers' | 'half' | keyof typeof RCODE

const sockets: Socket[] = []
async function nameservers(...behaviours: Behaviour[]): Promise<void> {
  dns.servers = await Promise.all(
    behaviours.map(async behaviour => {
      const socket = createSocket('udp4')
      sockets.push(socket)
      socket.on('message', (query, from) => {
        const end = query.indexOf(0, 12) + 5 // header, name, type and class
        const isA = query.readUInt16BE(end - 4) === 1
        // `half`: SERVFAIL for A, silence for AAAA.
        if (behaviour === 'silent' || (behaviour === 'half' && !isA)) return
        const rcode =
          behaviour === 'answers'
            ? 0
            : RCODE[behaviour === 'half' ? 'SERVFAIL' : behaviour]
        const reply = Buffer.from(query.subarray(0, end))
        reply[2] = 0x81 // a response, recursion desired
        reply[3] = 0x80 | rcode
        reply.writeUInt16BE(0, 10) // no additional records
        if (behaviour !== 'answers' || !isA) {
          socket.send(reply, from.port, from.address)
          return
        }
        reply.writeUInt16BE(1, 6) // one answer: A, IN, 60 s, 4 bytes
        const record = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]
        socket.send(
          Buffer.concat([
            reply,
            Buffer.from([...record, ...PUBLIC.split('.').map(Number)])
          ]),
          from.port,
          from.address
        )
      })
      await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve))
      return `127.0.0.1:${(socket.address() as AddressInfo).port}`
    })
  )
}

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close()
  resetRelayGuardForTests()
})

describe('resolvePublicRelay with more than one nameserver', () => {
  it.each<Behaviour[]>([
    ['silent', 'answers'],
    ['SERVFAIL', 'answers'],
    ['REFUSED', 'answers'],
    ['silent', 'SERVFAIL', 'answers']
  ])('goes on past one that fails: %s, %s, %s', async (...behaviours) => {
    await nameservers(...behaviours)
    await expect(resolvePublicRelay('relay.example')).resolves.toEqual([PUBLIC])
  })

  it('does not start on the next one after the deadline', async () => {
    await nameservers('half', 'silent')
    const start = performance.now()
    await expect(resolvePublicRelay('relay.example')).rejects.toMatchObject({
      reason: 'unresolved'
    })
    expect(performance.now() - start).toBeLessThan(2500) // the deadline is 2 s
  })

  it('refuses the name when all of them fail', async () => {
    await nameservers('SERVFAIL', 'REFUSED')
    await expect(resolvePublicRelay('relay.example')).rejects.toMatchObject({
      reason: 'unresolved'
    })
  })
})
