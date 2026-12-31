import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { lookupMock, requestMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  requestMock: vi.fn()
}))

vi.mock('node:dns/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return {
    ...actual,
    lookup: lookupMock,
    default: { ...actual, lookup: lookupMock }
  }
})
vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    request: requestMock,
    default: { ...actual, request: requestMock }
  }
})
vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return {
    ...actual,
    request: requestMock,
    default: { ...actual, request: requestMock }
  }
})
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveLocalDestination: vi.fn(async () => null),
  resolveSelfOrigin: vi.fn(async () => 'https://lawallet.example')
}))

import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { getConfig } from '@/lib/config'
import {
  precacheProfileImage,
  precacheProfileImages,
  resolveProfileCacheDir
} from '@/lib/nostr/profile-image-cache'

const NPUB = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdl7y9r'
const IMAGE_URL = 'https://images.example/avatar.png'
const PNG = { 'content-type': 'image/png' }

/** Where each name lives. `internal.example` is not on the internet. */
const ADDRESSES: Record<string, string> = {
  'images.example': '93.184.216.34',
  'cdn.example': '93.184.216.35',
  'internal.example': '10.0.0.5'
}

interface Answer {
  status: number
  body?: Uint8Array
  headers?: Record<string, string>
}

/** Every request answers with the next queued response. */
function answer(...responses: Answer[]) {
  requestMock.mockImplementation(
    (_url: unknown, _opts: unknown, onResponse: (res: unknown) => void) => ({
      once() {
        return this
      },
      end() {
        const next = responses.shift() ?? { status: 500 }
        const handlers: Record<string, (arg?: unknown) => void> = {}
        let destroyed = false
        const res = {
          statusCode: next.status,
          headers: next.headers ?? {},
          on(event: string, handler: (arg?: unknown) => void) {
            handlers[event] = handler
            return res
          },
          once(event: string, handler: (arg?: unknown) => void) {
            handlers[event] = handler
            return res
          },
          destroy(error: Error) {
            destroyed = true
            handlers.error?.(error)
          }
        }
        onResponse(res)
        handlers.data?.(Buffer.from(next.body ?? []))
        if (!destroyed) handlers.end?.()
      }
    })
  )
}

const redirectTo = (location: string): Answer => ({
  status: 302,
  headers: { location }
})

/** The host and the address the socket was pinned to, per request. */
function requests() {
  return requestMock.mock.calls.map(([url, options]) => {
    let pinned = ''
    options.lookup('', {}, (_error: unknown, address: string) => {
      pinned = address
    })
    return { host: (url as URL).hostname, pinned }
  })
}

const precache = (remoteUrl = IMAGE_URL) =>
  precacheProfileImage(
    { npub: NPUB, kind: 'AVATAR', remoteUrl },
    { cacheDir: tempDir }
  )

/** What the cache row recorded for the last attempt. */
function recorded(kind: 'AVATAR' | 'COVER' = 'AVATAR') {
  const call = vi
    .mocked(prismaMock.nostrProfileImageCache.upsert)
    .mock.calls.find(([args]) => args.where.npub_kind?.kind === kind)
  return (call?.[0] as { update: Record<string, any> }).update
}

let tempDir: string

beforeEach(async () => {
  resetPrismaMock()
  vi.clearAllMocks()
  requestMock.mockReset()
  lookupMock.mockReset()
  lookupMock.mockImplementation(async (hostname: string) => [
    { address: ADDRESSES[hostname], family: 4 }
  ])
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lawallet-nostr-cache-'))
  vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockResolvedValue(
    {} as any
  )
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('precacheProfileImage', () => {
  it('writes valid image bytes and stores cache metadata', async () => {
    answer({ status: 200, body: new Uint8Array([1, 2, 3]), headers: PNG })

    await precache()

    expect(recorded()).toMatchObject({
      remoteUrl: IMAGE_URL,
      contentType: 'image/png',
      byteSize: 3,
      failedAt: null,
      lastError: null
    })
    expect(recorded().cachePath).toContain(tempDir)
    await expect(fs.stat(recorded().cachePath)).resolves.toMatchObject({
      size: 3
    })
    // Resolved once, and the socket goes to the address that was checked.
    expect(lookupMock).toHaveBeenCalledTimes(1)
    expect(requests()).toEqual([
      { host: 'images.example', pinned: '93.184.216.34' }
    ])
  })

  it('rejects private image URLs without throwing to the caller', async () => {
    await expect(precache('http://127.0.0.1/a.png')).resolves.toBeUndefined()

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded()).toMatchObject({
      failedAt: expect.any(Date),
      lastError: expect.stringContaining('Private image hosts')
    })
  })

  it('refuses a hostname that resolves to a private address', async () => {
    await precache('https://internal.example/a.png')

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toContain('Private image hosts')
  })

  it('refuses a hostname with one private answer among public ones', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 }
    ])

    await precache()

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toContain('Private image hosts')
  })

  it('checks every answer, also those it would not connect to', async () => {
    lookupMock.mockResolvedValue([
      ...[1, 2, 3, 4].map(n => ({ address: `93.184.216.${n}`, family: 4 })),
      { address: '10.0.0.5', family: 4 }
    ])

    await precache()

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toContain('Private image hosts')
  })

  it('stops at a redirect to a private address', async () => {
    answer(redirectTo('https://internal.example/secret'), {
      status: 200,
      body: new Uint8Array([1]),
      headers: PNG
    })

    await precache()

    expect(requests()).toEqual([
      { host: 'images.example', pinned: '93.184.216.34' }
    ])
    expect(recorded().lastError).toContain('Private image hosts')
    expect(recorded().cachePath).toBeNull()
  })

  it('stops at a redirect to a private address written as an IP', async () => {
    answer(redirectTo('http://10.0.0.5/secret.png'))
    await precache()

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(recorded().lastError).toContain('Private image hosts')
  })

  it('refuses a URL with credentials, also as a redirect', async () => {
    await precache('https://user:pass@images.example/a.png')
    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toContain('must not contain credentials')

    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockClear()
    answer(redirectTo('https://user@cdn.example/a.png'))
    await precache()
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(recorded().lastError).toContain('must not contain credentials')
  })

  it('stops at a redirect to a local name or another scheme', async () => {
    answer(redirectTo('http://localhost:5432/'))
    await precache()
    expect(recorded().lastError).toContain('Local image hostnames')

    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockClear()
    answer(redirectTo('file:///etc/passwd'))
    await precache()
    expect(recorded().lastError).toContain('Only http(s)')

    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('follows a short redirect chain, checking and pinning every hop', async () => {
    answer(
      redirectTo('https://cdn.example/a'),
      redirectTo('/b'),
      redirectTo('https://images.example/final.png'),
      { status: 200, body: new Uint8Array([1, 2]), headers: PNG }
    )

    await precache()

    expect(requests()).toEqual([
      { host: 'images.example', pinned: '93.184.216.34' },
      { host: 'cdn.example', pinned: '93.184.216.35' },
      { host: 'cdn.example', pinned: '93.184.216.35' },
      { host: 'images.example', pinned: '93.184.216.34' }
    ])
    expect(lookupMock).toHaveBeenCalledTimes(4)
    expect(recorded()).toMatchObject({ byteSize: 2, lastError: null })
  })

  it('gives up on a redirect chain over the limit', async () => {
    answer(
      redirectTo('https://cdn.example/1'),
      redirectTo('https://cdn.example/2'),
      redirectTo('https://cdn.example/3'),
      redirectTo('https://cdn.example/4'),
      { status: 200, body: new Uint8Array([1]), headers: PNG }
    )

    await precache()

    expect(requestMock).toHaveBeenCalledTimes(4)
    expect(recorded().lastError).toBe('Image redirected too many times')
  })

  it('records unsupported content types as cache failures', async () => {
    answer({
      status: 200,
      body: Buffer.from('not image'),
      headers: { 'content-type': 'text/html' }
    })

    await precache()

    expect(recorded()).toMatchObject({
      cachePath: null,
      lastError: expect.stringContaining('Unsupported image content type')
    })
  })

  it('records images over 5MB as cache failures', async () => {
    answer({
      status: 200,
      body: new Uint8Array(5 * 1024 * 1024 + 1),
      headers: { 'content-type': 'image/jpeg' }
    })

    await precache()

    expect(recorded()).toMatchObject({
      cachePath: null,
      lastError: 'Image response is too large'
    })
  })

  it('records an image sent with a content-encoding as a cache failure', async () => {
    answer({
      status: 200,
      body: new Uint8Array([1]),
      headers: { ...PNG, 'content-encoding': 'gzip' }
    })

    await precache()

    expect(recorded()).toMatchObject({
      cachePath: null,
      lastError: 'Image was sent with a content-encoding'
    })
  })

  it('records a failed status and forgets the copy it had', async () => {
    answer({ status: 404 })

    await precache()

    expect(recorded()).toEqual({
      remoteUrl: IMAGE_URL,
      cachePath: null,
      contentType: null,
      byteSize: null,
      sha256: null,
      cachedAt: null,
      failedAt: expect.any(Date),
      lastError: 'Image fetch failed with 404'
    })
  })

  it('records a hostname that does not resolve', async () => {
    lookupMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))

    await expect(precache()).resolves.toBeUndefined()

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toBe('getaddrinfo ENOTFOUND')
  })

  it('records a connection that fails', async () => {
    requestMock.mockImplementation(() => {
      const handlers: Record<string, (error: Error) => void> = {}
      return {
        once(event: string, handler: (error: Error) => void) {
          handlers[event] = handler
        },
        end: () => handlers.error(new Error('socket hang up'))
      }
    })

    await expect(precache()).resolves.toBeUndefined()

    expect(recorded()).toMatchObject({
      cachePath: null,
      lastError: 'socket hang up'
    })
  })

  it('refuses an SVG, which can carry script, and an unnamed type', async () => {
    const body = new Uint8Array([1])
    answer({ status: 200, body, headers: { 'content-type': 'image/svg+xml' } })
    await precache()
    expect(recorded()).toMatchObject({
      cachePath: null,
      lastError: 'Unsupported image content type: image/svg+xml'
    })

    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockClear()
    answer({ status: 200, body })
    await precache()
    expect(recorded().lastError).toBe('Unsupported image content type: unknown')

    expect(await fs.readdir(tempDir)).toEqual([])
  })

  it('reads the type whatever its casing and parameters, and names the file after it', async () => {
    answer({
      status: 200,
      body: new Uint8Array([1, 2, 3]),
      headers: { 'content-type': 'IMAGE/JPEG; charset=binary' }
    })

    await precache()

    expect(recorded()).toMatchObject({
      contentType: 'image/jpeg',
      cachePath: expect.stringMatching(/avatar-[0-9a-f]{64}\.jpg$/)
    })
    await expect(fs.readFile(recorded().cachePath)).resolves.toEqual(
      Buffer.from([1, 2, 3])
    )
  })

  it('connects to a public IPv6 address in the URL, and never to a private one', async () => {
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })
    await precache('https://[2606:4700:4700::1111]/a.png')
    expect(recorded().lastError).toBeNull()
    expect(requests()).toEqual([
      { host: '[2606:4700:4700::1111]', pinned: '2606:4700:4700::1111' }
    ])

    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockClear()
    await precache('http://[fd00::1]/a.png')
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(recorded().lastError).toContain('Private image hosts')

    expect(lookupMock).not.toHaveBeenCalled()
  })

  it('gives up on a DNS lookup that never answers', async () => {
    vi.useFakeTimers()
    lookupMock.mockReturnValue(new Promise(() => {}))

    const pending = precache()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(prismaMock.nostrProfileImageCache.upsert).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await pending

    expect(requestMock).not.toHaveBeenCalled()
    expect(recorded().lastError).toBe('Image DNS lookup timed out')
  })

  it('gives every hop what is left of one time budget', async () => {
    vi.useFakeTimers()
    answer(redirectTo('https://cdn.example/a'))
    // The first hop answers at once; the second lookup hangs.
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockReturnValueOnce(new Promise(() => {}))

    const pending = precache()
    await vi.advanceTimersByTimeAsync(10_000)
    await pending

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(recorded().lastError).toBe('Image DNS lookup timed out')
  })
})

describe('precacheProfileImages', () => {
  it('stores the cover even though the avatar fails', async () => {
    lookupMock.mockImplementation(async (hostname: string) => {
      if (hostname === 'gone.example') throw new Error('no such host')
      return [{ address: ADDRESSES[hostname], family: 4 }]
    })
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })

    await precacheProfileImages(
      {
        npub: NPUB,
        picture: 'https://gone.example/a.png',
        banner: 'https://cdn.example/banner.png'
      },
      { cacheDir: tempDir }
    )

    expect(recorded('AVATAR').lastError).toBe('no such host')
    expect(recorded('COVER')).toMatchObject({
      contentType: 'image/png',
      lastError: null
    })
  })

  it('does not fail the caller when the database refuses the row', async () => {
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })
    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockRejectedValue(
      new Error('db down')
    )

    await expect(
      precacheProfileImages(
        { npub: NPUB, picture: IMAGE_URL },
        { cacheDir: tempDir }
      )
    ).resolves.toBeUndefined()
  })

  it('does nothing for a profile without pictures', async () => {
    await precacheProfileImages({ npub: NPUB }, { cacheDir: tempDir })

    expect(lookupMock).not.toHaveBeenCalled()
    expect(prismaMock.nostrProfileImageCache.upsert).not.toHaveBeenCalled()
  })

  it('loads six images at a time, however many profiles were asked for', async () => {
    let open = 0
    let most = 0
    const answers: (() => void)[] = []
    lookupMock.mockImplementation(async () => {
      most = Math.max(most, ++open)
      await new Promise<void>(resolve => answers.push(resolve))
      open--
      throw new Error('no such host')
    })

    const all = Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        precacheProfileImages(
          {
            npub: `${NPUB}${i}`,
            picture: IMAGE_URL,
            banner: 'https://cdn.example/banner.png'
          },
          { cacheDir: tempDir }
        )
      )
    )
    for (let i = 0; i < 20; i++) {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0))
      answers.shift()!()
    }
    await all

    expect(most).toBe(6)
    expect(lookupMock).toHaveBeenCalledTimes(20)

    // The slots are free again.
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })
    vi.mocked(prismaMock.nostrProfileImageCache.upsert).mockClear()
    await precacheProfileImages(
      { npub: NPUB, picture: IMAGE_URL },
      { cacheDir: tempDir }
    )
    expect(recorded().lastError).toBeNull()
  })

  it('does not load an image again while it waits or loads', async () => {
    let answerDns: (value: unknown) => void = () => {}
    lookupMock.mockReturnValue(
      new Promise(resolve => {
        answerDns = resolve
      })
    )
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })
    const load = () =>
      precacheProfileImages(
        { npub: NPUB, picture: IMAGE_URL },
        { cacheDir: tempDir }
      )

    const first = load()
    await load()
    answerDns([{ address: '93.184.216.34', family: 4 }])
    await first
    expect(requestMock).toHaveBeenCalledTimes(1)

    // Once done, it can be loaded again.
    answer({ status: 200, body: new Uint8Array([1]), headers: PNG })
    await load()
    expect(requestMock).toHaveBeenCalledTimes(2)
  })
})

describe('resolveProfileCacheDir', () => {
  it('prefers an explicit directory, then the configured one', () => {
    vi.mocked(getConfig).mockReturnValueOnce({
      nostrProfileCache: { dir: '/var/lib/lawallet/profiles' }
    } as ReturnType<typeof getConfig>)

    expect(resolveProfileCacheDir('/tmp/override')).toBe('/tmp/override')
    expect(resolveProfileCacheDir()).toBe('/var/lib/lawallet/profiles')
  })

  it('defaults to the data volume in production and to the project elsewhere', () => {
    expect(resolveProfileCacheDir()).toBe(
      path.resolve(process.cwd(), '.cache/nostr-profiles')
    )

    vi.stubEnv('NODE_ENV', 'production')
    expect(resolveProfileCacheDir()).toBe('/app/data/nostr-profiles')
  })
})
