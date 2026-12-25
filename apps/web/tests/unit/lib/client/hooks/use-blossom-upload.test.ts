import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { NSecSigner } from '@nostrify/nostrify'
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { server } from '@/tests/mocks/server'
import { DEFAULT_BLOSSOM_SERVERS } from '@/lib/client/blossom-defaults'

const ctx = vi.hoisted(() => ({
  auth: { signer: null as unknown, requestSigner: vi.fn() },
  settings: { data: undefined as { blossom_servers?: string } | undefined }
}))

vi.mock('@/components/admin/auth-context', () => ({ useAuth: () => ctx.auth }))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ctx.settings
}))

import { useBlossomUpload } from '@/lib/client/hooks/use-blossom-upload'

// Plain http on purpose: the first TLS request through the interceptor costs
// several seconds of one-time setup, and the hook does not care about scheme.
const ONE = 'http://blossom.one.test'
const TWO = 'http://blossom.two.test'

const secretKey = generateSecretKey()
const pubkey = getPublicKey(secretKey)

const hexOf = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')

const sha256 = async (bytes: ArrayBuffer | Uint8Array) =>
  hexOf(await crypto.subtle.digest('SHA-256', bytes as ArrayBuffer))

const BYTES = new Uint8Array(100).map((_, i) => i)

function pngFile(name = 'card.png') {
  return new File([BYTES], name, { type: 'image/png' })
}

async function descriptorFor(origin: string) {
  const hash = await sha256(BYTES)
  return {
    url: `${origin}/${hash}.png`,
    sha256: hash,
    size: BYTES.length,
    type: 'image/png',
    uploaded: 1_700_000_000
  }
}

/** The signed event inside an `Authorization: Nostr <base64(utf-8 json)>`. */
function decodeAuth(header: string | null) {
  expect(header).toMatch(/^Nostr /)
  const binary = atob(header!.slice('Nostr '.length))
  return JSON.parse(
    new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
  )
}

function configure(servers: string[] | string | undefined) {
  ctx.settings.data =
    servers === undefined
      ? {}
      : {
          blossom_servers:
            typeof servers === 'string' ? servers : JSON.stringify(servers)
        }
}

interface Put {
  url: string
  auth: string | null
  contentType: string | null
  bodyHash: string
}

// The upload is cross-origin with an Authorization header, so the browser
// preflights it: a Blossom server has to allow that.
const preflight = () =>
  new HttpResponse(null, {
    status: 204,
    headers: { 'Access-Control-Allow-Origin': '*' }
  })

/** Answers `PUT <origin>/upload` and records what each server received. */
function serve(responders: Record<string, () => Response | Promise<Response>>) {
  const puts: Put[] = []
  server.use(
    ...Object.entries(responders).flatMap(([origin, respond]) => [
      http.options(`${origin}/upload`, preflight),
      http.put(`${origin}/upload`, async ({ request }) => {
        puts.push({
          url: request.url,
          auth: request.headers.get('authorization'),
          contentType: request.headers.get('content-type'),
          bodyHash: await sha256(await request.arrayBuffer())
        })
        return respond()
      })
    ])
  )
  return puts
}

type Hook = { current: ReturnType<typeof useBlossomUpload> }

/** Runs an upload to completion and returns its result or its error. */
async function run(result: Hook, file: File) {
  let outcome: any
  await act(async () => {
    outcome = await result.current.upload(file).catch((e: unknown) => e)
  })
  return outcome
}

beforeEach(() => {
  ctx.auth.signer = new NSecSigner(secretKey)
  ctx.auth.requestSigner = vi.fn(async () => {
    throw new Error('requestSigner should not be needed')
  })
  configure([ONE, TWO])
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useBlossomUpload — against the servers', () => {
  it('signs one upload authorization for the file hash and PUTs the file to every server', async () => {
    configure([`${ONE}//`, TWO])
    const puts = serve({
      [ONE]: async () => HttpResponse.json(await descriptorFor(ONE)),
      [TWO]: async () => HttpResponse.json(await descriptorFor(TWO))
    })
    const { result } = renderHook(() => useBlossomUpload())
    const file = pngFile('ñandú 🚀.png')

    const uploaded = await run(result, file)

    const hash = await sha256(BYTES)
    // Trailing slashes in the setting do not end up in the URL.
    expect(puts.map(p => p.url).sort()).toEqual([
      `${ONE}/upload`,
      `${TWO}/upload`
    ])
    for (const put of puts) {
      expect(put.contentType).toBe('image/png')
      expect(put.bodyHash).toBe(hash)
    }
    // The same authorization is reused for every server.
    expect(puts[0].auth).toBe(puts[1].auth)
    const event = decodeAuth(puts[0].auth)
    expect(verifyEvent(event)).toBe(true)
    expect(event.pubkey).toBe(pubkey)
    expect(event.kind).toBe(24242)
    expect(event.tags).toContainEqual(['t', 'upload'])
    expect(event.tags).toContainEqual(['x', hash])
    const expiration = Number(
      event.tags.find((t: string[]) => t[0] === 'expiration')[1]
    )
    expect(expiration).toBeGreaterThan(Date.now() / 1000)
    // A non-Latin1 file name survives the header encoding.
    expect(event.content).toBe('Upload ñandú 🚀.png')

    // The first configured server's descriptor is the result.
    expect(uploaded).toEqual({
      url: `${ONE}/${hash}.png`,
      sha256: hash,
      descriptor: await descriptorFor(ONE)
    })
    expect(result.current).toMatchObject({
      progress: 100,
      uploading: false,
      error: null,
      hasServers: true
    })
  })

  it('succeeds with the server that accepted when another one refuses', async () => {
    serve({
      [ONE]: () => new HttpResponse('disk full', { status: 507 }),
      [TWO]: async () => HttpResponse.json(await descriptorFor(TWO))
    })
    const { result } = renderHook(() => useBlossomUpload())

    const uploaded = await run(result, pngFile())

    expect(uploaded.url).toBe((await descriptorFor(TWO)).url)
    expect(result.current.error).toBeNull()
    expect(result.current.progress).toBe(100)
  })

  it('fails naming every server and its reason when all of them refuse', async () => {
    serve({
      [ONE]: () =>
        new HttpResponse('ignored body', {
          status: 413,
          headers: {
            'X-Reason': 'File too large',
            'Access-Control-Expose-Headers': 'X-Reason'
          }
        }),
      [TWO]: () => new HttpResponse('Unauthorized pubkey', { status: 401 })
    })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe(
      `All Blossom servers failed: ${ONE}/upload → 413 File too large; ${TWO}/upload → 401 Unauthorized pubkey`
    )
    expect(result.current.error).toBe(err)
    expect(result.current.uploading).toBe(false)
    expect(result.current.progress).toBe(0)
  })

  it('treats a 200 that is not a blob descriptor as a failure of that server', async () => {
    configure([ONE])
    serve({ [ONE]: () => new HttpResponse('<html>ok</html>') })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err.message).toContain(`Invalid JSON from ${ONE}/upload`)
    expect(result.current.error).toBe(err)
  })

  it('reports an unreachable server as a network error, not as a refusal', async () => {
    configure([ONE])
    serve({ [ONE]: () => HttpResponse.error() })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err.message).toBe(
      `All Blossom servers failed: Network error uploading to ${ONE}/upload`
    )
  })

  it('clears a previous failure once a later upload succeeds', async () => {
    configure([ONE])
    serve({ [ONE]: () => new HttpResponse('nope', { status: 500 }) })
    const { result } = renderHook(() => useBlossomUpload())
    await run(result, pngFile())
    expect(result.current.error).not.toBeNull()

    serve({ [ONE]: async () => HttpResponse.json(await descriptorFor(ONE)) })
    await run(result, pngFile())

    expect(result.current.error).toBeNull()
    expect(result.current.progress).toBe(100)
  })

  it('refuses a descriptor whose hash is not the uploaded file’s', async () => {
    configure([ONE])
    serve({
      [ONE]: () =>
        HttpResponse.json({
          url: `${ONE}/${'f'.repeat(64)}.png`,
          sha256: 'f'.repeat(64),
          size: BYTES.length,
          type: 'image/png',
          uploaded: 1
        })
    })
    const { result } = renderHook(() => useBlossomUpload())

    expect(await run(result, pngFile())).toBeInstanceOf(Error)
  })
})

describe('useBlossomUpload — which servers', () => {
  it.each([
    ['an explicit empty list', '[]'],
    ['a malformed value', 'not json'],
    ['a value that is not a list', '{"url":"http://blossom.one.test"}']
  ])(
    'uploads nowhere and asks for no signature when the setting is %s',
    async (_label, raw) => {
      configure(raw)
      const puts = serve({ [ONE]: () => HttpResponse.json({}) })
      const signEvent = vi.fn()
      ctx.auth.signer = { signEvent }
      const { result } = renderHook(() => useBlossomUpload())
      expect(result.current.hasServers).toBe(false)

      const err = await run(result, pngFile())

      expect(err.message).toBe(
        'No Blossom servers configured. Add one in Infrastructure settings.'
      )
      expect(signEvent).not.toHaveBeenCalled()
      expect(puts).toEqual([])
      expect(result.current.uploading).toBe(false)
    }
  )

  it('skips blank and non-string entries of the list', async () => {
    configure(JSON.stringify(['', '   ', 7, null, ONE]))
    const puts = serve({
      [ONE]: async () => HttpResponse.json(await descriptorFor(ONE))
    })
    const { result } = renderHook(() => useBlossomUpload())

    await run(result, pngFile())

    expect(puts.map(p => p.url)).toEqual([`${ONE}/upload`])
  })
})

describe('useBlossomUpload — signing', () => {
  it('asks the user to unlock a signer when none is in memory, and signs with it', async () => {
    configure([ONE])
    ctx.auth.signer = null
    ctx.auth.requestSigner = vi.fn(async () => new NSecSigner(secretKey))
    const puts = serve({
      [ONE]: async () => HttpResponse.json(await descriptorFor(ONE))
    })
    const { result } = renderHook(() => useBlossomUpload())

    await run(result, pngFile())

    expect(ctx.auth.requestSigner).toHaveBeenCalledOnce()
    expect(decodeAuth(puts[0].auth).pubkey).toBe(pubkey)
  })

  it('is uploading from the start, while the user unlocks a signer', async () => {
    let dismiss = (_: Error) => {}
    ctx.auth.signer = null
    ctx.auth.requestSigner = vi.fn(
      () => new Promise((_, reject) => (dismiss = reject))
    )
    const { result } = renderHook(() => useBlossomUpload())

    let outcome!: Promise<unknown>
    act(() => {
      outcome = result.current.upload(pngFile()).catch((e: unknown) => e)
    })
    expect(result.current.uploading).toBe(true)

    await act(async () => {
      dismiss(new Error('Signer unlock cancelled'))
      await outcome
    })
    expect(result.current.uploading).toBe(false)
  })

  it('uploads nothing when the user dismisses the unlock dialog', async () => {
    ctx.auth.signer = null
    ctx.auth.requestSigner = vi.fn(async () => {
      throw new Error('Signer unlock was cancelled')
    })
    const puts = serve({ [ONE]: () => HttpResponse.json({}) })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err.message).toBe('Signer unlock was cancelled')
    expect(puts).toEqual([])
    expect(result.current.uploading).toBe(false)
  })

  it('uploads nothing and reports the reason when the signer refuses to sign', async () => {
    ctx.auth.signer = {
      signEvent: async () => {
        throw new Error('User rejected the request')
      }
    }
    const puts = serve({ [ONE]: () => HttpResponse.json({}) })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err.message).toBe('User rejected the request')
    expect(puts).toEqual([])
    expect(result.current).toMatchObject({
      error: err,
      uploading: false,
      progress: 0
    })
  })

  it('uploads nothing when the signer hands back an unsigned event', async () => {
    ctx.auth.signer = { signEvent: async (draft: object) => draft }
    const puts = serve({ [ONE]: () => HttpResponse.json({}) })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err.message).toBe('Signer returned an unsigned or malformed event')
    expect(puts).toEqual([])
  })

  it('reports a bunker’s plain-text refusal as an Error', async () => {
    ctx.auth.signer = {
      signEvent: async () => {
        throw 'user denied the request'
      }
    }
    serve({ [ONE]: () => HttpResponse.json({}) })
    const { result } = renderHook(() => useBlossomUpload())

    const err = await run(result, pngFile())

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('user denied the request')
    expect(result.current.error).toBe(err)
  })
})

// Progress and cancellation need the request held open and driven by hand.
class FakeXhr {
  static sent: FakeXhr[] = []
  upload: { onprogress: ((e: object) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  statusText = ''
  responseText = ''
  responseType = ''
  url = ''
  headers: Record<string, string> = {}
  aborted = false

  open(_method: string, url: string) {
    this.url = url
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }
  getResponseHeader() {
    return null
  }
  send() {
    FakeXhr.sent.push(this)
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  progress(loaded: number, total: number, lengthComputable = true) {
    this.upload.onprogress?.({ loaded, total, lengthComputable })
  }
  respond(status: number, body: string, statusText = '') {
    this.status = status
    this.statusText = statusText
    this.responseText = body
    this.onload?.()
  }
}

describe('useBlossomUpload — requests held open', () => {
  beforeEach(() => {
    FakeXhr.sent = []
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
  })

  /**
   * Starts an upload and waits until `count` requests are on the wire. The
   * upload's promise comes back wrapped, or awaiting this would await it.
   */
  async function start(result: Hook, count: number, file = pngFile()) {
    let pending!: Promise<unknown>
    await act(async () => {
      pending = result.current.upload(file)
      pending.catch(() => {})
      await vi.waitFor(() => expect(FakeXhr.sent).toHaveLength(count))
    })
    return { pending }
  }

  const settle = (pending: Promise<unknown>) =>
    act(async () => {
      await pending.catch(() => {})
    })

  it('reports the share of bytes sent across all servers, then 100 once done', async () => {
    const { result } = renderHook(() => useBlossomUpload())
    const { pending } = await start(result, 2)
    const [one, two] = FakeXhr.sent
    expect(result.current).toMatchObject({ uploading: true, progress: 0 })

    act(() => one.progress(50, 100))
    expect(result.current.progress).toBe(25)

    act(() => two.progress(100, 100))
    expect(result.current.progress).toBe(75)

    // An event without a known length says nothing about the share sent.
    act(() => one.progress(99, 0, false))
    expect(result.current.progress).toBe(75)

    const descriptor = JSON.stringify(await descriptorFor(ONE))
    await act(async () => {
      one.respond(200, descriptor)
      two.respond(200, descriptor)
      await pending
    })
    expect(result.current).toMatchObject({ uploading: false, progress: 100 })
  })

  it('falls back to the shipped servers when the setting was never touched', async () => {
    configure(undefined)
    const { result } = renderHook(() => useBlossomUpload())
    expect(result.current.hasServers).toBe(true)

    const { pending } = await start(result, DEFAULT_BLOSSOM_SERVERS.length)

    expect(FakeXhr.sent.map(x => x.url)).toEqual(
      DEFAULT_BLOSSOM_SERVERS.map(s => `${s}/upload`)
    )
    act(() => result.current.reset())
    await settle(pending)
  })

  it('falls back to the status text when a refusal has no reason header or body', async () => {
    configure([ONE])
    const { result } = renderHook(() => useBlossomUpload())
    const { pending } = await start(result, 1)

    FakeXhr.sent[0].respond(503, '', 'Service Unavailable')
    await settle(pending)

    expect(result.current.error?.message).toBe(
      `All Blossom servers failed: ${ONE}/upload → 503 Service Unavailable`
    )
  })

  it('cancels the requests in flight on reset()', async () => {
    const { result } = renderHook(() => useBlossomUpload())
    const { pending } = await start(result, 2)

    act(() => result.current.reset())
    await settle(pending)

    expect(FakeXhr.sent.map(x => x.aborted)).toEqual([true, true])
    await expect(pending).rejects.toThrow('Upload aborted')
    expect(result.current.uploading).toBe(false)
    expect(result.current.progress).toBe(0)
  })

  it('cancels the requests in flight when the component unmounts', async () => {
    const { result, unmount } = renderHook(() => useBlossomUpload())
    const { pending } = await start(result, 2)

    unmount()

    expect(FakeXhr.sent.map(x => x.aborted)).toEqual([true, true])
    await expect(pending).rejects.toThrow('Upload aborted')
  })

  it('sends nothing when the upload is cancelled while the signer is still signing', async () => {
    let sign!: () => void
    const real = new NSecSigner(secretKey)
    ctx.auth.signer = {
      signEvent: (draft: Parameters<NSecSigner['signEvent']>[0]) =>
        new Promise(resolve => {
          sign = () => resolve(real.signEvent(draft))
        })
    }
    const { result } = renderHook(() => useBlossomUpload())
    let pending!: Promise<unknown>
    await act(async () => {
      pending = result.current.upload(pngFile())
      pending.catch(() => {})
      await vi.waitFor(() => expect(sign).toEqual(expect.any(Function)))
    })

    act(() => result.current.reset())
    sign()
    await settle(pending)

    await expect(pending).rejects.toThrow('Upload aborted')
    expect(FakeXhr.sent).toEqual([])
  })

  it('cancels the previous upload when a new one starts, and completes the new one', async () => {
    configure([ONE])
    const { result } = renderHook(() => useBlossomUpload())
    const { pending: first } = await start(result, 1)
    const { pending: second } = await start(result, 2)

    expect(FakeXhr.sent[0].aborted).toBe(true)
    await expect(first).rejects.toThrow('Upload aborted')

    const descriptor = await descriptorFor(ONE)
    await act(async () => {
      FakeXhr.sent[1].respond(200, JSON.stringify(descriptor))
      await second
    })
    await expect(second).resolves.toMatchObject({ url: descriptor.url })
    expect(result.current).toMatchObject({
      uploading: false,
      progress: 100,
      error: null
    })
  })

  it('keeps a replacement upload marked as uploading and cancellable', async () => {
    configure([ONE])
    const { result } = renderHook(() => useBlossomUpload())
    const { pending: first } = await start(result, 1)
    await start(result, 2)
    await settle(first)

    expect(result.current.uploading).toBe(true)
    act(() => result.current.reset())
    expect(FakeXhr.sent[1].aborted).toBe(true)
  })
})
