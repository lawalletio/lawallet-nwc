import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import {
  clearAll,
  clearForKey,
  prune,
  readByPaymentHash,
  readRecent,
  upsertMany
} from '@/lib/client/cache/activity-cache'
import {
  STORE_NWC_TX,
  __resetIdbForTests,
  openDb
} from '@/lib/client/cache/idb'
import type { NwcTransaction } from '@/lib/client/nwc'

const WALLET_A = 'aaaaaaaaaaaaaaaa'
const WALLET_B = 'bbbbbbbbbbbbbbbb'

function tx(paymentHash: string, createdAt: number, amountSats = 1000) {
  return {
    type: 'incoming',
    amountSats,
    feesPaidSats: 0,
    description: '',
    paymentHash,
    preimage: null,
    settledAt: null,
    createdAt
  } satisfies NwcTransaction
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

describe('activity cache wallet isolation', () => {
  it('keeps the same payment hash separate per wallet (a payment between two local wallets)', async () => {
    await upsertMany(WALLET_A, [{ ...tx('shared', 1, 500), type: 'outgoing' }])
    await upsertMany(WALLET_B, [tx('shared', 1, 500)])

    expect((await readByPaymentHash(WALLET_A, 'shared'))?.type).toBe('outgoing')
    expect((await readByPaymentHash(WALLET_B, 'shared'))?.type).toBe('incoming')
    expect(await readRecent(WALLET_A)).toHaveLength(1)
  })

  it('never returns another wallet transaction by payment hash', async () => {
    await upsertMany(WALLET_A, [tx('only-a', 1)])

    expect(await readByPaymentHash(WALLET_B, 'only-a')).toBeNull()
    expect(await readRecent(WALLET_B)).toEqual([])
  })

  it('pruning one wallet leaves the other untouched', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1), tx('a2', 2), tx('a3', 3)])
    await upsertMany(WALLET_B, [tx('b1', 1), tx('b2', 2)])

    await prune(WALLET_A, 1)

    expect((await readRecent(WALLET_A)).map(t => t.paymentHash)).toEqual(['a3'])
    expect(await readRecent(WALLET_B)).toHaveLength(2)
  })

  it('serves and touches nothing for an empty wallet key', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1)])

    await upsertMany('', [tx('orphan', 5)])
    await prune('', 0)
    await clearForKey('')

    expect(await readRecent('')).toEqual([])
    expect(await readByPaymentHash('', 'a1')).toBeNull()
    expect(await readByPaymentHash(WALLET_A, '')).toBeNull()
    expect(await readRecent(WALLET_A)).toHaveLength(1)
  })

  it('wipes every wallet on logout', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1)])
    await upsertMany(WALLET_B, [tx('b1', 1)])

    await clearAll()

    expect(await readRecent(WALLET_A)).toEqual([])
    expect(await readRecent(WALLET_B)).toEqual([])
  })
})

describe('activity cache rows', () => {
  it('returns transactions in the network shape, without cache bookkeeping fields', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1)])

    expect(await readRecent(WALLET_A)).toEqual([tx('a1', 1)])
    expect(await readByPaymentHash(WALLET_A, 'a1')).toEqual(tx('a1', 1))
  })

  it('updates a pending transaction in place when it settles', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1)])
    await upsertMany(WALLET_A, [
      { ...tx('a1', 1), settledAt: 99, preimage: 'ff' }
    ])

    expect(await readRecent(WALLET_A)).toEqual([
      { ...tx('a1', 1), settledAt: 99, preimage: 'ff' }
    ])
  })

  it('keeps everything when asked to prune to zero or fewer rows', async () => {
    await upsertMany(WALLET_A, [tx('a1', 1), tx('a2', 2)])

    await prune(WALLET_A, 0)
    await prune(WALLET_A, -1)

    expect(await readRecent(WALLET_A)).toHaveLength(2)
  })

  it('ignores a foreign row that does not belong to any wallet index', async () => {
    const db = await openDb()
    await new Promise<void>(resolve => {
      const write = db.transaction(STORE_NWC_TX, 'readwrite')
      write.objectStore(STORE_NWC_TX).put({ compositeKey: 'junk', v: 2 })
      write.oncomplete = () => resolve()
    })
    await upsertMany(WALLET_A, [tx('a1', 1)])

    expect(await readRecent(WALLET_A)).toEqual([tx('a1', 1)])
  })
})

describe('activity cache without IndexedDB', () => {
  beforeEach(() => {
    // @ts-expect-error simulating private mode / a browser without IndexedDB
    globalThis.indexedDB = undefined
    __resetIdbForTests()
  })

  it('reads as empty instead of failing the activity screen', async () => {
    expect(await readRecent(WALLET_A)).toEqual([])
    expect(await readByPaymentHash(WALLET_A, 'a1')).toBeNull()
  })

  it('swallows write and cleanup failures', async () => {
    await expect(upsertMany(WALLET_A, [tx('a1', 1)])).resolves.toBeUndefined()
    await expect(prune(WALLET_A, 1)).resolves.toBeUndefined()
    await expect(clearForKey(WALLET_A)).resolves.toBeUndefined()
    await expect(clearAll()).resolves.toBeUndefined()
  })
})
