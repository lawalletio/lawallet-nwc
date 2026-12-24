import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import {
  INDEX_BY_NWC_AND_TIME,
  STORE_NWC_TX,
  __resetIdbForTests,
  idbBulkPut,
  idbDeleteByIndexRange,
  idbGet,
  idbReadIndexDesc,
  openDb
} from '@/lib/client/cache/idb'

interface Row {
  compositeKey: string
  nwcKey: string
  createdAt: number
}

const row = (nwcKey: string, createdAt: number): Row => ({
  compositeKey: `${nwcKey}:${createdAt}`,
  nwcKey,
  createdAt
})
const rangeOf = (nwcKey: string) =>
  IDBKeyRange.bound([nwcKey, -Infinity], [nwcKey, Infinity])
const readAll = (nwcKey: string, limit = 100) =>
  idbReadIndexDesc<Row>(
    STORE_NWC_TX,
    INDEX_BY_NWC_AND_TIME,
    rangeOf(nwcKey),
    limit
  )

/** An `indexedDB.open` whose request fires `event` instead of succeeding. */
function failingFactory(event: 'onerror' | 'onblocked', error?: Error) {
  return {
    open() {
      const request: Record<string, unknown> = { error }
      queueMicrotask(() => (request[event] as () => void)())
      return request
    }
  } as unknown as IDBFactory
}

const realIndexedDb = globalThis.indexedDB

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  __resetIdbForTests()
})

afterEach(() => {
  globalThis.indexedDB = realIndexedDb
  __resetIdbForTests()
})

describe('openDb', () => {
  it('fails with a clear error where IndexedDB does not exist', async () => {
    // @ts-expect-error simulating a browser without IndexedDB
    globalThis.indexedDB = undefined

    await expect(openDb()).rejects.toThrow('IndexedDB is not available')
  })

  it('shares one connection between callers', async () => {
    const [a, b] = await Promise.all([openDb(), openDb()])
    expect(a).toBe(b)
  })

  it('creates the transaction store with its per-wallet time index', async () => {
    const db = await openDb()
    const store = db.transaction(STORE_NWC_TX).objectStore(STORE_NWC_TX)

    expect(store.keyPath).toBe('compositeKey')
    expect(store.index(INDEX_BY_NWC_AND_TIME).keyPath).toEqual([
      'nwcKey',
      'createdAt'
    ])
  })

  it('keeps the cached rows when the database is opened again after a reload', async () => {
    await idbBulkPut(STORE_NWC_TX, [row('a', 1)])
    __resetIdbForTests()

    expect(await readAll('a')).toEqual([row('a', 1)])
  })

  it('reports the browser error when the database cannot be opened', async () => {
    globalThis.indexedDB = failingFactory('onerror', new Error('disk full'))
    await expect(openDb()).rejects.toThrow('disk full')
  })

  it('reports a generic error when the browser gives none', async () => {
    globalThis.indexedDB = failingFactory('onerror')
    await expect(openDb()).rejects.toThrow('Failed to open IndexedDB')
  })

  it('tells the user to close other tabs when the open is blocked', async () => {
    globalThis.indexedDB = failingFactory('onblocked')
    await expect(openDb()).rejects.toThrow('close other LaWallet tabs')
  })
})

describe('idb helpers', () => {
  it('returns undefined for a key that was never stored', async () => {
    expect(await idbGet(STORE_NWC_TX, 'missing')).toBeUndefined()
  })

  it('reads a stored row back by its primary key', async () => {
    await idbBulkPut(STORE_NWC_TX, [row('a', 1)])
    expect(await idbGet(STORE_NWC_TX, 'a:1')).toEqual(row('a', 1))
  })

  it('rejects a read from a store that does not exist', async () => {
    await expect(idbGet('no-such-store', 'k')).rejects.toThrow()
  })

  it('rejects a row without its primary key instead of storing it', async () => {
    await expect(
      idbBulkPut(STORE_NWC_TX, [{ nwcKey: 'a', createdAt: 1 }])
    ).rejects.toThrow()
    expect(await readAll('a')).toEqual([])
  })

  it('does not open the database for an empty write', async () => {
    // @ts-expect-error simulating a browser without IndexedDB
    globalThis.indexedDB = undefined

    await expect(idbBulkPut(STORE_NWC_TX, [])).resolves.toBeUndefined()
  })

  it('reads one wallet newest-first, capped at the limit', async () => {
    await idbBulkPut(STORE_NWC_TX, [
      row('a', 1),
      row('a', 3),
      row('a', 2),
      row('b', 9)
    ])

    expect((await readAll('a')).map(r => r.createdAt)).toEqual([3, 2, 1])
    expect((await readAll('a', 2)).map(r => r.createdAt)).toEqual([3, 2])
    expect(await readAll('a', 0)).toEqual([])
  })

  it('overwrites a row with the same key instead of duplicating it', async () => {
    await idbBulkPut(STORE_NWC_TX, [row('a', 1)])
    await idbBulkPut(STORE_NWC_TX, [{ ...row('a', 1), settled: true }])

    expect(await readAll('a')).toEqual([{ ...row('a', 1), settled: true }])
  })

  it('deletes only the rows of the given wallet', async () => {
    await idbBulkPut(STORE_NWC_TX, [row('a', 1), row('a', 2), row('b', 1)])

    await idbDeleteByIndexRange(
      STORE_NWC_TX,
      INDEX_BY_NWC_AND_TIME,
      rangeOf('a')
    )

    expect(await readAll('a')).toEqual([])
    expect(await readAll('b')).toEqual([row('b', 1)])
  })
})
