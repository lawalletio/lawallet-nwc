// @vitest-environment node
import { createServer } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveLocalDestination: vi.fn(async () => null),
  resolveSelfOrigin: vi.fn(async () => 'https://lawallet.example')
}))

import { pinnedRequest } from '@/lib/proxy/lnurl'

let server: ReturnType<typeof createTcpServer> | undefined

afterEach(async () => {
  await new Promise(resolve => (server ? server.close(resolve) : resolve(null)))
  server = undefined
})

async function listen(created: ReturnType<typeof createTcpServer>) {
  server = created
  await new Promise<void>(resolve => created.listen(0, '127.0.0.1', resolve))
  return (created.address() as AddressInfo).port
}

describe('pinnedRequest on a real socket', () => {
  it('connects to the pinned address, whatever the hostname says', async () => {
    const seen: unknown[] = []
    const port = await listen(
      createServer((req, res) => {
        seen.push({
          host: req.headers.host,
          remote: req.socket.remoteAddress,
          encoding: req.headers['accept-encoding']
        })
        res.end('from the pinned address')
      })
    )

    // `.invalid` never resolves (RFC 6761): only the pin can reach the server.
    const response = await pinnedRequest(
      new URL(`http://pinned.invalid:${port}/x`),
      [{ address: '127.0.0.1', family: 4 }],
      {
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        maxBytes: 64,
        label: 'Peer'
      }
    )

    expect(response.body.toString()).toBe('from the pinned address')
    expect(seen).toEqual([
      {
        host: `pinned.invalid:${port}`,
        remote: '127.0.0.1',
        // The body is not decompressed here, so none may be asked for.
        encoding: 'identity'
      }
    ])
  })

  it('does not reuse a socket opened for another pin', async () => {
    const port = await listen(createServer((_req, res) => res.end('ok')))
    const get = (address: string, family: 4 | 6) =>
      pinnedRequest(
        new URL(`http://pinned.invalid:${port}/x`),
        [{ address, family }],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 2000,
          maxBytes: 64,
          label: 'Peer'
        }
      )

    await expect(get('127.0.0.1', 4)).resolves.toMatchObject({ status: 200 })
    // Nothing listens on the IPv6 loopback: this only succeeds by riding the
    // socket the first request left open to the same hostname.
    await expect(get('::1', 6)).rejects.toThrow()
  })

  it('falls back to the next checked address, and sends the body once', async () => {
    const bodies: string[] = []
    const port = await listen(
      createServer((req, res) => {
        let body = ''
        req.on('data', chunk => (body += chunk))
        req.on('end', () => {
          bodies.push(body)
          res.end('ok')
        })
      })
    )
    const post = (addresses: string[]) =>
      pinnedRequest(
        new URL(`http://pinned.invalid:${port}/x`),
        addresses.map(address => ({
          address,
          family: address.includes(':') ? 6 : 4
        })),
        {
          method: 'POST',
          headers: {},
          body: 'once',
          timeoutMs: 5000,
          maxBytes: 64,
          label: 'Peer'
        }
      )

    // Nothing listens on the IPv6 loopback.
    await expect(post(['::1', '127.0.0.1'])).resolves.toMatchObject({
      status: 200
    })
    expect(bodies).toEqual(['once'])
  })

  it('says something when no address can be connected to', async () => {
    const port = await listen(createServer())
    await new Promise(resolve => server!.close(resolve))
    server = undefined

    await expect(
      pinnedRequest(
        new URL(`http://pinned.invalid:${port}/x`),
        [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 }
        ],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 5000,
          maxBytes: 64,
          label: 'Peer'
        }
      )
    ).rejects.toThrow('Peer could not be connected to (ECONNREFUSED)')
  })

  it('settles when the peer answers with a protocol switch', async () => {
    const port = await listen(
      createTcpServer(socket => {
        socket.on('error', () => {})
        socket.once('data', () =>
          socket.write(
            'HTTP/1.1 101 S\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'
          )
        )
      })
    )

    await expect(
      pinnedRequest(
        new URL(`http://pinned.invalid:${port}/x`),
        [{ address: '127.0.0.1', family: 4 }],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 1000,
          maxBytes: 64,
          label: 'Peer'
        }
      )
    ).rejects.toThrow('Peer closed without a response')
  })
})
