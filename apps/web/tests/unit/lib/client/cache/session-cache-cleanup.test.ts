import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
// Real functions, observed.
vi.mock('@/lib/client/cache/key', { spy: true })

import {
  clearSessionCaches,
  waitForSessionCacheCleanup
} from '@/lib/client/cache/session-cache'
import { readRecent, upsertMany } from '@/lib/client/cache/activity-cache'
import { __resetIdbForTests } from '@/lib/client/cache/idb'
import { readAvatar, writeAvatar } from '@/lib/client/cache/avatar-cache'
import { clearNwcCacheKeyMemo } from '@/lib/client/cache/key'
import { readBalance, writeBalance } from '@/lib/client/cache/balance-cache'
import { swapRecipients } from '@/lib/client/swap-recipients-store'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const NWC_KEY = 'aaaaaaaaaaaaaaaa'
const TX = {
  type: 'incoming' as const,
  amountSats: 21,
  feesPaidSats: 0,
  description: 'previous account',
  paymentHash: 'hash',
  preimage: null,
  settledAt: null,
  createdAt: 1
}

const realIndexedDb = globalThis.indexedDB

function stubCaches(value: unknown) {
  Object.defineProperty(window, 'caches', { configurable: true, value })
}

function stubServiceWorker(value: unknown) {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value
  })
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  globalThis.indexedDB = new IDBFactory()
  __resetIdbForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (window as { caches?: unknown }).caches
  delete (navigator as { serviceWorker?: unknown }).serviceWorker
  globalThis.indexedDB = realIndexedDb
  __resetIdbForTests()
})

describe('clearSessionCaches', () => {
  it('removes the bank accounts the previous user paid', async () => {
    swapRecipients.remember({
      cvu: '0000003100000000000001',
      alias: 'ana.mp',
      bank: 'Brubank',
      icon: null,
      owners: [{ type: 'F', cuit: '27000000001', name: 'Ana' }]
    })

    await clearSessionCaches()

    expect(window.localStorage.getItem('lawallet-swap-recipients')).toBeNull()
  })

  it('forgets the profiles looked up, the currencies chosen and the wallet secrets in memory', async () => {
    writeAvatar('ana@example.com', { avatarUrl: null, name: 'Ana' })
    window.localStorage.setItem(
      'lawallet-active-currencies',
      JSON.stringify({ active: ['SAT', 'ARS'], selected: 'ARS' })
    )

    await clearSessionCaches()

    expect(readAvatar('ana@example.com')).toBeNull()
    expect(window.localStorage.getItem('lawallet-active-currencies')).toBeNull()
    // The memo is private to its module: that it is dropped is all one can see.
    expect(clearNwcCacheKeyMemo).toHaveBeenCalled()
  })

  it('removes the account data in session storage and keeps the rest', async () => {
    window.sessionStorage.setItem('lawallet-domain-wizard-step', '2')
    window.sessionStorage.setItem('other-app:state', 'keep')

    await clearSessionCaches()

    expect(
      window.sessionStorage.getItem('lawallet-domain-wizard-step')
    ).toBeNull()
    expect(window.sessionStorage.getItem('other-app:state')).toBe('keep')
  })

  it('still wipes balances and activity when Cache Storage fails', async () => {
    stubCaches({
      keys: vi.fn(async () => {
        throw new DOMException('denied', 'SecurityError')
      }),
      delete: vi.fn()
    })
    writeBalance(NWC_KEY, 21)
    await upsertMany(NWC_KEY, [TX])

    await expect(clearSessionCaches()).resolves.toBeUndefined()

    expect(readBalance(NWC_KEY)).toBeNull()
    expect(await readRecent(NWC_KEY)).toEqual([])
  })

  it('still wipes balances and activity when sessionStorage is blocked', async () => {
    window.sessionStorage.setItem('lawallet-domain-wizard-step', '2')
    blockStorage('sessionStorage', ['key'])
    writeBalance(NWC_KEY, 21)
    await upsertMany(NWC_KEY, [TX])

    await expect(clearSessionCaches()).resolves.toBeUndefined()

    expect(readBalance(NWC_KEY)).toBeNull()
    expect(await readRecent(NWC_KEY)).toEqual([])
  })

  it('tells the controlling service worker to drop its user data', async () => {
    const controller = { postMessage: vi.fn() }
    stubServiceWorker({
      controller,
      getRegistration: vi.fn(async () => ({ active: controller }))
    })

    await clearSessionCaches()
    await Promise.resolve()

    // The active worker is the controller: one message, not two.
    expect(controller.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'CLEAR_USER_DATA'
    })
  })

  it('also tells an active worker that does not control this page yet', async () => {
    const active = { postMessage: vi.fn() }
    stubServiceWorker({
      controller: null,
      getRegistration: vi.fn(async () => ({ active }))
    })

    await clearSessionCaches()
    await vi.waitFor(() =>
      expect(active.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'CLEAR_USER_DATA'
      })
    )
  })

  it('completes when the service worker registration cannot be read', async () => {
    stubServiceWorker({
      controller: null,
      getRegistration: vi.fn(async () => {
        throw new DOMException('denied', 'SecurityError')
      })
    })

    await expect(clearSessionCaches()).resolves.toBeUndefined()
  })
})

describe('waitForSessionCacheCleanup', () => {
  it('holds the next login until the previous account activity is gone', async () => {
    await upsertMany(NWC_KEY, [TX])

    void clearSessionCaches()
    await waitForSessionCacheCleanup()

    expect(await readRecent(NWC_KEY)).toEqual([])
  })

  it('waits for every cleanup when logout runs twice in a row', async () => {
    const order: string[] = []
    // The first scan ends after the second.
    const scans = [
      ['first', 30],
      ['second', 5]
    ] as const
    let next = 0
    stubCaches({
      keys: vi.fn(async () => {
        const [name, ms] = scans[next++]
        await new Promise(resolve => setTimeout(resolve, ms))
        order.push(`${name} scan`)
        return []
      }),
      delete: vi.fn()
    })

    void clearSessionCaches()
    void clearSessionCaches()
    await waitForSessionCacheCleanup()
    order.push('login may hydrate')

    expect(order).toEqual(['second scan', 'first scan', 'login may hydrate'])
  })
})
