import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { act, renderHook } from '@testing-library/react'
import { clearSessionCaches } from '@/lib/client/cache/session-cache'
import { writeBalance } from '@/lib/client/cache/balance-cache'
import {
  claimNotification,
  __resetSeenNotificationsForTests
} from '@/lib/client/cache/nwc-notification-dedupe'
import { readRecent, upsertMany } from '@/lib/client/cache/activity-cache'
import { __resetIdbForTests } from '@/lib/client/cache/idb'
import {
  claimPaymentDestinations,
  rememberPaymentDestination
} from '@/lib/client/payment-destinations'
import {
  recallActivityTx,
  rememberActivityTx
} from '@/lib/client/activity-detail-store'
import { sendActions, useSendFlow } from '@/lib/client/wallet-flow-store'
import {
  __resetContactsCacheForTests,
  contactsActions
} from '@/lib/client/contacts-store'
import {
  __resetCurrenciesCacheForTests,
  currenciesActions
} from '@/lib/client/currencies-store'

const NWC_KEY = 'aaaaaaaaaaaaaaaa'

describe('session cache cleanup', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    globalThis.indexedDB = new IDBFactory()
    __resetIdbForTests()
    __resetContactsCacheForTests()
    __resetCurrenciesCacheForTests()
    __resetSeenNotificationsForTests()
  })

  it('wipes account data from memory, storage, IndexedDB, and CacheStorage', async () => {
    const deleteCache = vi.fn(async () => true)
    Object.defineProperty(window, 'caches', {
      configurable: true,
      value: {
        keys: vi.fn(async () => [
          'lawallet-api-v2',
          'lawallet-pages-v2',
          'lawallet-static-v2'
        ]),
        delete: deleteCache
      }
    })

    writeBalance(NWC_KEY, 21)
    claimNotification(NWC_KEY, { type: 'incoming', paymentHash: 'hash' })
    contactsActions.add({
      name: 'Alice',
      lightningAddress: 'alice@example.com'
    })
    currenciesActions.add('USD')
    window.localStorage.setItem('lawallet-nostr-profiles', '{"alice":{}}')
    window.localStorage.setItem('lawallet-api-cache', '{"entries":{}}')
    // Device-wide appearance is a preference, not authenticated account data.
    window.localStorage.setItem('lawallet-theme-color', '#123456')
    window.sessionStorage.setItem('lawallet:pending-invoice', '{"id":"old"}')
    window.sessionStorage.setItem('lawallet:first-load-done', '1')
    await upsertMany(NWC_KEY, [
      {
        type: 'incoming',
        amountSats: 21,
        feesPaidSats: 0,
        description: 'old payment',
        paymentHash: 'hash',
        preimage: null,
        settledAt: null,
        createdAt: 1
      }
    ])

    await clearSessionCaches()

    expect(
      window.localStorage.getItem(`lawallet-balance:${NWC_KEY}`)
    ).toBeNull()
    expect(
      window.localStorage.getItem(`lawallet-nwc-seen:${NWC_KEY}`)
    ).toBeNull()
    expect(window.localStorage.getItem('lawallet-contacts')).toBeNull()
    expect(window.localStorage.getItem('lawallet-active-currencies')).toBeNull()
    expect(window.localStorage.getItem('lawallet-nostr-profiles')).toBeNull()
    expect(window.localStorage.getItem('lawallet-api-cache')).toBeNull()
    expect(window.localStorage.getItem('lawallet-theme-color')).toBe('#123456')
    expect(window.sessionStorage.getItem('lawallet:pending-invoice')).toBeNull()
    expect(window.sessionStorage.getItem('lawallet:first-load-done')).toBeNull()
    expect(await readRecent(NWC_KEY)).toEqual([])
    expect(deleteCache).toHaveBeenCalledWith('lawallet-api-v2')
    expect(deleteCache).not.toHaveBeenCalledWith('lawallet-pages-v2')
    expect(deleteCache).not.toHaveBeenCalledWith('lawallet-static-v2')
  })

  it('forgets who the last account paid and the payment it was composing', async () => {
    const tx = {
      type: 'outgoing' as const,
      amountSats: 21,
      feesPaidSats: 0,
      description: 'coffee',
      paymentHash: 'hash',
      preimage: null,
      settledAt: null,
      createdAt: 1
    }
    rememberPaymentDestination('hash', {
      address: 'alice@example.com',
      name: null,
      avatarUrl: null,
      comment: null
    })
    rememberActivityTx(tx)
    const send = renderHook(() => useSendFlow())
    act(() => sendActions.setAmount(2100))
    expect(send.result.current.amountSats).toBe(2100)

    await act(() => clearSessionCaches())

    expect(
      window.localStorage.getItem('lawallet-payment-destinations')
    ).toBeNull()
    expect(recallActivityTx('hash')).toBeNull()
    expect(send.result.current.amountSats).toBeNull()
  })

  describe('who the account paid, kept only on this device', () => {
    const DESTINATIONS = 'lawallet-payment-destinations'
    const alice = {
      address: 'alice@example.com',
      name: null,
      avatarUrl: null,
      comment: null
    }
    const ACCOUNT = 'a'.repeat(64)
    const OTHER = 'b'.repeat(64)

    it('survives a session that expired with its credentials kept', async () => {
      claimPaymentDestinations(ACCOUNT)
      rememberPaymentDestination('hash', alice)
      window.sessionStorage.setItem('lawallet:pending-invoice', '{"id":"old"}')
      window.sessionStorage.setItem('lawallet:first-load-done', '1')

      await clearSessionCaches({ keepPaymentDestinations: true })
      claimPaymentDestinations(ACCOUNT)

      expect(window.localStorage.getItem(DESTINATIONS)).toContain('alice@')
      // An address invoice may be paid already.
      expect(window.sessionStorage.getItem('lawallet:pending-invoice')).toBe(
        '{"id":"old"}'
      )
      // Everything else still goes.
      expect(
        window.sessionStorage.getItem('lawallet:first-load-done')
      ).toBeNull()
    })

    it('is dropped when a different account signs in afterwards', async () => {
      claimPaymentDestinations(ACCOUNT)
      rememberPaymentDestination('hash', alice)
      await clearSessionCaches({ keepPaymentDestinations: true })

      claimPaymentDestinations(OTHER)

      expect(window.localStorage.getItem(DESTINATIONS)).toBeNull()
    })

    it('is dropped by an explicit sign-out', async () => {
      claimPaymentDestinations(ACCOUNT)
      rememberPaymentDestination('hash', alice)

      await clearSessionCaches()

      expect(window.localStorage.getItem(DESTINATIONS)).toBeNull()
    })
  })
})
