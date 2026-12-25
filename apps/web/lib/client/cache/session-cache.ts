'use client'

import { clearApiCache } from '@/lib/client/hooks/use-api'
import { clearAllBalances } from '@/lib/client/cache/balance-cache'
import { clearAllSeenNotifications } from '@/lib/client/cache/nwc-notification-dedupe'
import { clearAll as clearAllActivity } from '@/lib/client/cache/activity-cache'
import { clearNwcCacheKeyMemo } from '@/lib/client/cache/key'
import { clearContactsCache } from '@/lib/client/contacts-store'
import { clearSwapRecipients } from '@/lib/client/swap-recipients-store'
import { clearCurrencyPreferences } from '@/lib/client/currencies-store'
import { clearNostrProfileCache } from '@/lib/client/cache/nostr-profile-cache'
import { dismissActivationBonus } from '@/lib/client/activation-bonus-notice'
import { clearAllAvatars } from '@/lib/client/cache/avatar-cache'
import { clearPaymentDestinations } from '@/lib/client/payment-destinations'
import { clearActivityDetailStore } from '@/lib/client/activity-detail-store'
import { resetAllFlows } from '@/lib/client/wallet-flow-store'

// API reads only. The page cache holds the precached app shell, which is not
// account data; the service worker prunes its other entries on logout.
const USER_CACHE_STORAGE_PREFIXES = ['lawallet-api-']
/** An invoice for an address that may be paid. It names its account. */
export const PENDING_INVOICE_KEY = 'lawallet:pending-invoice'
const USER_SESSION_STORAGE_PREFIXES = [
  PENDING_INVOICE_KEY,
  'lawallet:first-load-done',
  'lawallet-loading-recovery-at',
  'lawallet-domain-wizard-'
]
const CLEAR_USER_DATA_MESSAGE = 'CLEAR_USER_DATA'

let cleanupPromise: Promise<void> = Promise.resolve()

function removeSessionStorageData(keepPendingInvoice?: boolean): void {
  if (typeof window === 'undefined') return
  try {
    const keys: string[] = []
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const key = window.sessionStorage.key(i)
      if (
        key &&
        !(keepPendingInvoice && key === PENDING_INVOICE_KEY) &&
        USER_SESSION_STORAGE_PREFIXES.some(prefix => key.startsWith(prefix))
      ) {
        keys.push(key)
      }
    }
    for (const key of keys) window.sessionStorage.removeItem(key)
  } catch {
    // Storage can be disabled in private browsing.
  }
}

async function clearBrowserCacheStorage(): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return
  try {
    const names = await window.caches.keys()
    await Promise.all(
      names
        .filter(name =>
          USER_CACHE_STORAGE_PREFIXES.some(prefix => name.startsWith(prefix))
        )
        .map(name => window.caches.delete(name))
    )
  } catch {
    // CacheStorage is best-effort; auth cleanup must still complete.
  }
}

function notifyServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return
  }

  const message = { type: CLEAR_USER_DATA_MESSAGE }
  navigator.serviceWorker.controller?.postMessage(message)
  void navigator.serviceWorker
    .getRegistration()
    .then(registration => {
      const active = registration?.active
      if (active && active !== navigator.serviceWorker.controller) {
        active.postMessage(message)
      }
    })
    .catch(() => {})
}

/**
 * Clears every account-scoped browser cache. Synchronous stores are wiped
 * before this returns; asynchronous IndexedDB/CacheStorage cleanup continues
 * through the returned promise.
 *
 * `keepPaymentDestinations` is for a session that expired with its credentials
 * kept: who the account paid, and an address invoice it may have paid, are
 * stored nowhere else, and the same account is expected back. A different account signing in drops them (see
 * `claimPaymentDestinations`).
 */
export function clearSessionCaches(
  options: { keepPaymentDestinations?: boolean } = {}
): Promise<void> {
  clearApiCache()
  clearAllBalances()
  clearAllSeenNotifications()
  clearNwcCacheKeyMemo()
  clearContactsCache()
  clearSwapRecipients()
  clearCurrencyPreferences()
  clearNostrProfileCache()
  clearAllAvatars()
  if (!options.keepPaymentDestinations) clearPaymentDestinations()
  clearActivityDetailStore()
  dismissActivationBonus()
  resetAllFlows()
  removeSessionStorageData(options.keepPaymentDestinations)
  notifyServiceWorker()

  cleanupPromise = Promise.all([
    cleanupPromise.catch(() => {}),
    clearAllActivity(),
    clearBrowserCacheStorage()
  ]).then(() => {})

  return cleanupPromise
}

/**
 * Login and identity-swap flows await this barrier so they cannot hydrate
 * while a preceding logout is still deleting IndexedDB/CacheStorage data.
 */
export function waitForSessionCacheCleanup(): Promise<void> {
  return cleanupPromise
}
