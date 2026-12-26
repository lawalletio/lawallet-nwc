'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { nwcCacheKey } from '@/lib/client/cache/key'
import { readBalance, writeBalance } from '@/lib/client/cache/balance-cache'
import { upsertMany } from '@/lib/client/cache/activity-cache'

/**
 * Minimal shape of a NIP-47 transaction that we care about for UI.
 * Keep this aligned with `Nip47Transaction` from `@getalby/sdk`.
 */
export interface NwcTransactionEvent {
  type: 'incoming' | 'outgoing'
  amountSats: number
  feesPaidSats: number
  description: string
  paymentHash: string
  settledAt: number | null
}

/**
 * NWC relay connection status derived from request outcomes.
 * - `idle`     — no NWC configured
 * - `connecting` — a request is in flight and we don't yet have a confirmed
 *   successful response (initial load or after a failure)
 * - `connected` — the most recent request succeeded
 * - `disconnected` — the most recent request failed (relay unreachable,
 *   timeout, etc.)
 */
export type NwcStatus = 'idle' | 'connecting' | 'connected' | 'disconnected'

export interface NwcBalanceState {
  /** Current balance in sats. Null while loading or on error. */
  sats: number | null
  loading: boolean
  error: Error | null
  /** Manually trigger a refetch. */
  refetch: () => void
  /** Unix timestamp (ms) when the balance was last refreshed. */
  updatedAt: number | null
  /** Live connection status. */
  status: NwcStatus
  /**
   * `true` while the displayed `sats` came from the local cache and a
   * fresh value hasn't landed yet. Consumers use this to render a
   * skeleton-pulse on the cached number rather than swapping it for a
   * spinner. Flips to `false` on the first successful `getBalance()`.
   */
  fromCache: boolean
}

const DEFAULT_POLL_MS = 30_000

/**
 * `@getalby/sdk` (and the nostr-tools relay pool underneath it) logs to
 * `console.error` *before* rejecting when the wallet's relays are
 * unreachable:
 *   - `Failed to request …`            — a NIP-47 request timed out
 *   - `failed to connect to any relay` — the pool gave up; the second
 *     arg is an `AggregateError: All promises were rejected`
 * Both flood devtools (and pop the Next.js dev error overlay) on every
 * poll tick when a relay is down. Our hook already catches the rejection
 * and drives the UI status + a one-time toast, so these logs are pure
 * noise. Suppress them exactly once per app load — matched by message
 * prefix so unrelated errors still surface.
 */
const SUPPRESSED_SDK_ERROR_PREFIXES = [
  'Failed to request',
  'failed to connect to any relay'
]
let sdkConsolePatchInstalled = false
function installSdkConsolePatch() {
  if (sdkConsolePatchInstalled) return
  sdkConsolePatchInstalled = true
  if (typeof window === 'undefined') return
  const orig = console.error
  console.error = (...args: unknown[]) => {
    const first = args[0]
    if (
      typeof first === 'string' &&
      SUPPRESSED_SDK_ERROR_PREFIXES.some(p => first.startsWith(p))
    ) {
      return
    }
    orig.apply(console, args as [])
  }
}

/**
 * Connects to a NWC wallet via the Alby SDK and reads the balance.
 * Polls on an interval to keep the value fresh. Cleans up the underlying
 * relay connection when the NWC string changes or the component unmounts.
 *
 * When `onTransaction` is provided, subscribes to NIP-47 notifications
 * (`payment_received` / `payment_sent`) for real-time updates.
 *
 * Connection changes are silent unless `announceStatus` is set — the wallet
 * surfaces render `status` inline (RelayErrorBadge) and don't want a toast
 * on every relay hiccup.
 */
export function useNwcBalance(
  nwcString: string | null,
  opts?: {
    pollMs?: number
    onTransaction?: (tx: NwcTransactionEvent) => void
    /** Toast on connect/disconnect transitions. Off by default. */
    announceStatus?: boolean
  }
): NwcBalanceState {
  const pollMs = opts?.pollMs ?? DEFAULT_POLL_MS
  const announceStatus = opts?.announceStatus ?? false
  // Seed lazily from the local cache so a reload paints the last-seen
  // balance immediately. `nwcCacheKey` is synchronous (FNV-1a) so this
  // happens in the same tick as state init — no flash of `null` and no
  // microtask gap before the cache hit lands.
  const initial = () => {
    if (!nwcString) {
      return {
        sats: null as number | null,
        fromCache: false,
        updatedAt: null as number | null
      }
    }
    const cached = readBalance(nwcCacheKey(nwcString))
    if (!cached) {
      return { sats: null, fromCache: false, updatedAt: null }
    }
    return { sats: cached.sats, fromCache: true, updatedAt: cached.fetchedAt }
  }

  const [sats, setSats] = useState<number | null>(() => initial().sats)
  const [fromCache, setFromCache] = useState<boolean>(() => initial().fromCache)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [updatedAt, setUpdatedAt] = useState<number | null>(
    () => initial().updatedAt
  )
  const [status, setStatus] = useState<NwcStatus>('idle')

  // Another wallet starts from its own last-seen balance, or from none: never
  // from the balance of the wallet before it.
  const [shownFor, setShownFor] = useState(nwcString)
  if (shownFor !== nwcString) {
    const seed = initial()
    setShownFor(nwcString)
    setSats(seed.sats)
    setFromCache(seed.fromCache)
    setUpdatedAt(seed.updatedAt)
    setError(null)
  }

  // Internal nonce for a manual refetch trigger
  const [nonce, setNonce] = useState(0)
  const refetch = useCallback(() => setNonce(n => n + 1), [])

  // Track the active client so subsequent runs can close it cleanly
  const clientRef = useRef<{ close: () => void } | null>(null)

  // Keep the latest callback in a ref so we don't tear down the subscription
  // every time the parent re-renders with a new function identity.
  const onTransactionRef = useRef(opts?.onTransaction)
  useEffect(() => {
    onTransactionRef.current = opts?.onTransaction
  }, [opts?.onTransaction])

  // Track the last announced status so we only toast on transitions.
  // Initially `null` so the very first tick doesn't flash a disconnect
  // toast while we're still establishing the subscription.
  const lastAnnouncedRef = useRef<NwcStatus | null>(null)

  useEffect(() => {
    if (!nwcString) {
      setSats(null)
      setError(null)
      setLoading(false)
      setStatus('idle')
      setFromCache(false)
      lastAnnouncedRef.current = null
      return
    }

    // Resolve once per nwcString change; reused inside the closure for
    // both balance and activity-cache writes.
    const nwcKey = nwcCacheKey(nwcString)

    // The nwcString may have changed since the last render; re-seed from
    // cache so a wallet swap paints the new wallet's last-seen balance.
    const seeded = readBalance(nwcKey)
    if (seeded) {
      setSats(seeded.sats)
      setUpdatedAt(seeded.fetchedAt)
      setFromCache(true)
    } else {
      setFromCache(false)
    }

    installSdkConsolePatch()
    setStatus('connecting')

    let cancelled = false
    let intervalId: ReturnType<typeof setInterval> | null = null
    let pollInBackground: (() => void) | null = null
    let unsubscribe: (() => void) | null = null
    let subscribeRetryTimer: ReturnType<typeof setTimeout> | null = null
    let subscribeInFlight = false
    let notificationsLive = false
    let subscribeAttempt = 0
    let needsResubscribe = false
    // Per-request id so only the most recent in-flight `fetchOnce` may
    // commit state. `fetchOnce` is fired from both the poll `setInterval`
    // and the un-awaited NIP-47 notification callback, so two requests can
    // overlap. Without this guard the request that settles last wins
    // regardless of initiation order — a stale, later-resolving result
    // (e.g. an older `getBalance` that times out 10 s after a newer fetch
    // already succeeded) would clobber the current status/toast.
    let reqId = 0

    async function load() {
      // Dynamic import keeps the SDK out of the initial bundle
      const { NWCClient } = await import('@getalby/sdk')

      // Tear down the previous client before creating a new one
      try {
        clientRef.current?.close()
      } catch {
        // ignore
      }

      const client = new NWCClient({ nostrWalletConnectUrl: nwcString! })
      clientRef.current = client

      // `background` fetches (poll ticks, payment notifications, tab
      // refocus) refresh silently; only the first load and a manual
      // `refetch` (which re-runs this effect) flip `loading`.
      async function fetchOnce(fromNotification = false, background = false) {
        if (cancelled) return
        const myId = ++reqId
        if (!background) setLoading(true)
        try {
          const res = await client.getBalance()
          // Ignore stale results from an in-flight fetch that is no longer
          // the latest (a newer fetch was started while this one was
          // pending). The newer fetch owns the state.
          if (cancelled || myId !== reqId) return
          // NWC returns balance in msats
          const fresh = Math.floor(res.balance / 1000)
          setSats(fresh)
          setError(null)
          setUpdatedAt(Date.now())
          setStatus('connected')
          setFromCache(false)
          // Persist for the next reload; failures (quota, disabled
          // storage) are swallowed by `writeBalance`.
          writeBalance(nwcKey, fresh)
          if (announceStatus && lastAnnouncedRef.current === 'disconnected') {
            toast.success('Wallet reconnected')
          }
          lastAnnouncedRef.current = 'connected'
          // A failed poll usually means the relay socket died — resubscribe
          // NIP-47 so payment cues resume without waiting for a remount.
          // Notification-triggered fetches must not mark the socket dead:
          // the subscription just delivered the event.
          if (needsResubscribe) {
            needsResubscribe = false
            subscribeAttempt = 0
            notificationsLive = false
            if (subscribeRetryTimer) {
              clearTimeout(subscribeRetryTimer)
              subscribeRetryTimer = null
            }
            void subscribeNotifications()
          }
        } catch (err) {
          if (cancelled || myId !== reqId) return
          const e = err instanceof Error ? err : new Error(String(err))
          setError(e)
          setStatus('disconnected')
          // Only announce the transition once per disconnection. Subsequent
          // poll ticks while still down stay silent so we don't spam a
          // toast every 30 s on a flaky relay.
          if (lastAnnouncedRef.current !== 'disconnected') {
            const isTimeout = /reply timeout/i.test(e.message)
            if (announceStatus) {
              toast.error(
                isTimeout
                  ? 'Wallet relay timed out. Retrying in the background…'
                  : 'Wallet disconnected. Retrying in the background…'
              )
            }
            lastAnnouncedRef.current = 'disconnected'
          }
          if (!fromNotification) {
            needsResubscribe = true
          }
        } finally {
          if (!cancelled && myId === reqId) setLoading(false)
        }
      }

      function scheduleSubscribeRetry() {
        if (cancelled || subscribeRetryTimer) return
        const delay = Math.min(
          30_000,
          1_000 * 2 ** Math.min(subscribeAttempt, 5)
        )
        subscribeAttempt += 1
        subscribeRetryTimer = setTimeout(() => {
          subscribeRetryTimer = null
          void subscribeNotifications()
        }, delay)
      }

      async function subscribeNotifications() {
        if (cancelled || subscribeInFlight || notificationsLive) return
        subscribeInFlight = true
        try {
          try {
            unsubscribe?.()
          } catch {
            // ignore
          }
          unsubscribe = null
          unsubscribe = await client.subscribeNotifications(
            notification => {
              if (cancelled) return
              const tx = notification.notification
              // Refresh balance on any payment event so the UI stays in sync
              fetchOnce(true, true)
              const event = {
                type: tx.type,
                amountSats: Math.floor(tx.amount / 1000),
                feesPaidSats: Math.floor((tx.fees_paid ?? 0) / 1000),
                description: tx.description ?? '',
                paymentHash: tx.payment_hash,
                settledAt: tx.settled_at ? tx.settled_at * 1000 : null
              }
              onTransactionRef.current?.(event)
              // Mirror the new tx into the activity cache so the next reload
              // (or a freshly-mounted ActivityScreen) paints with it
              // pre-applied. `upsertMany` swallows IDB errors itself.
              upsertMany(nwcKey, [
                {
                  type: event.type,
                  amountSats: event.amountSats,
                  feesPaidSats: event.feesPaidSats,
                  description: event.description,
                  paymentHash: event.paymentHash,
                  preimage: null,
                  settledAt: event.settledAt,
                  createdAt: event.settledAt ?? Date.now()
                }
              ])
            },
            ['payment_received', 'payment_sent']
          )
          if (cancelled) {
            try {
              unsubscribe?.()
            } catch {
              // ignore
            }
            unsubscribe = null
            return
          }
          notificationsLive = true
          subscribeAttempt = 0
        } catch {
          // Wallet may not support notifications, or the relay dropped
          // the socket. Polling still works; retry with backoff.
          notificationsLive = false
          scheduleSubscribeRetry()
        } finally {
          subscribeInFlight = false
        }
      }

      await fetchOnce()
      // A hidden tab skips polls; returning to it refreshes right away.
      pollInBackground = () => {
        if (!document.hidden) void fetchOnce(false, true)
      }
      intervalId = setInterval(pollInBackground, pollMs)
      document.addEventListener('visibilitychange', pollInBackground)
      await subscribeNotifications()
    }

    load().catch(err => {
      if (!cancelled) {
        setError(err instanceof Error ? err : new Error(String(err)))
        setLoading(false)
      }
    })

    return () => {
      cancelled = true
      if (intervalId) clearInterval(intervalId)
      if (pollInBackground) {
        document.removeEventListener('visibilitychange', pollInBackground)
      }
      if (subscribeRetryTimer) clearTimeout(subscribeRetryTimer)
      try {
        unsubscribe?.()
      } catch {
        // ignore
      }
      try {
        clientRef.current?.close()
      } catch {
        // ignore
      }
      clientRef.current = null
    }
  }, [nwcString, pollMs, nonce, announceStatus])

  return { sats, loading, error, refetch, updatedAt, status, fromCache }
}
