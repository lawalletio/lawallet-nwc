import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const SRC = '/animations/treasure-chest.lottie'
const BYTES = Uint8Array.from([1, 2, 3, 4]).buffer

type Chest = typeof import('@/lib/client/treasure-chest-cache')

/** The module memoises the download for the page, so each case gets its own copy. */
async function load(): Promise<Chest> {
  vi.resetModules()
  return import('@/lib/client/treasure-chest-cache')
}

function stubCacheStorage(hit?: ArrayBuffer) {
  const put = vi.fn(async (_key: string, _copy: Response) => {})
  const match = vi.fn(async () =>
    hit ? { arrayBuffer: async () => hit } : undefined
  )
  const open = vi.fn(async () => ({ match, put }))
  vi.stubGlobal('caches', { open })
  return { open, match, put }
}

function download(status = 200) {
  return stubFetch(async () => new Response(BYTES.slice(0), { status }))
}

beforeEach(() => {
  vi.stubGlobal('caches', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('preloadTreasureChest', () => {
  it('downloads the animation once, however many screens ask for it', async () => {
    stubCacheStorage()
    const fetchMock = download()
    const { preloadTreasureChest } = await load()

    const [a, b] = await Promise.all([
      preloadTreasureChest(),
      preloadTreasureChest()
    ])
    const c = await preloadTreasureChest()

    expect(new Uint8Array(a)).toEqual(new Uint8Array(BYTES))
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(SRC)
  })

  it('keeps a copy in Cache Storage for the next visit', async () => {
    const cache = stubCacheStorage()
    download()
    const { preloadTreasureChest } = await load()

    await preloadTreasureChest()
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledOnce())

    expect(cache.open).toHaveBeenCalledWith('lawallet-lottie-v1')
    const [key, copy] = cache.put.mock.calls[0]
    expect(key).toBe(SRC)
    expect(new Uint8Array(await copy.arrayBuffer())).toEqual(
      new Uint8Array(BYTES)
    )
  })

  it('plays from Cache Storage without touching the network on a later visit', async () => {
    stubCacheStorage(BYTES)
    const fetchMock = download()
    const { preloadTreasureChest } = await load()

    const buffer = await preloadTreasureChest()

    expect(buffer).toBe(BYTES)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails with the HTTP status and retries on the next call instead of caching the failure', async () => {
    const cache = stubCacheStorage()
    download(503)
    const { preloadTreasureChest } = await load()

    await expect(preloadTreasureChest()).rejects.toThrow(
      'Treasure chest failed to load (503)'
    )
    expect(cache.put).not.toHaveBeenCalled()

    const retry = download()
    expect(new Uint8Array(await preloadTreasureChest())).toEqual(
      new Uint8Array(BYTES)
    )
    expect(retry).toHaveBeenCalledOnce()
  })

  it('downloads normally when Cache Storage is blocked (private mode)', async () => {
    const open = vi.fn(async () => {
      throw new DOMException('denied', 'SecurityError')
    })
    vi.stubGlobal('caches', { open })
    const fetchMock = download()
    const { preloadTreasureChest } = await load()

    const buffer = await preloadTreasureChest()
    // Read attempt, then the write attempt after the download.
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))

    expect(new Uint8Array(buffer)).toEqual(new Uint8Array(BYTES))
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('still serves the page from memory when saving the copy fails', async () => {
    const cache = stubCacheStorage()
    cache.put.mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    const fetchMock = download()
    const { preloadTreasureChest } = await load()

    await preloadTreasureChest()
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledOnce())
    await preloadTreasureChest()

    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
