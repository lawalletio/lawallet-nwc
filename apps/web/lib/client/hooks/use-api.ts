'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useAuth } from '@/components/admin/auth-context'
import { useSSEVersion, type SSEEventType } from '@/lib/client/hooks/use-sse'
import { ApiClientError } from '@/lib/client/api-client'

export interface UseApiResult<T> {
  data: T | null
  loading: boolean
  error: Error | null
  /**
   * Re-runs the fetch. Returns a Promise that resolves once the new data
   * (or error) has been committed to state, so callers who want to hold a
   * local "busy" flag across both a mutation *and* the subsequent refetch
   * can `await` this to avoid the button briefly flickering enabled
   * between the two phases.
   */
  refetch: () => Promise<void>
}

/**
 * Maps an API path to its corresponding SSE event type for auto-refresh.
 */
function getEventTypeForPath(path: string): SSEEventType | null {
  if (path === '/api/remote-wallets/forwarding-map')
    return 'remote-wallet-forwarding:updated'
  if (
    /^\/api\/remote-wallets\/[^/]+\/(receive-action|forwarding-receipts|forwarding-activity)/.test(
      path
    )
  )
    return 'remote-wallet-forwarding:updated'
  if (/^\/api\/remote-wallets\/[^/]+\/payments\//.test(path))
    return 'invoices:updated'
  if (
    /^\/api\/remote-wallets\/[^/]+\/(notifications|notification-deliveries)/.test(
      path
    )
  )
    return 'remote-wallet-notifications:updated'
  // Listener dashboard refreshes when the webhook route emits
  // `listener:updated` (new NWC connection events / errors).
  if (path.startsWith('/api/admin/listener')) return 'listener:updated'
  if (path.startsWith('/api/lightning-addresses')) return 'addresses:updated'
  if (/^\/api\/wallet\/addresses\/[^/]+\/proxy-balance/.test(path))
    return 'invoices:updated'
  // Per-address invoices feed has to match before the generic
  // `/api/wallet/addresses` rule below — otherwise invoice refreshes would
  // be tied to the `addresses:updated` event instead of `invoices:updated`.
  if (/^\/api\/wallet\/addresses\/[^/]+\/invoices/.test(path))
    return 'invoices:updated'
  if (path.startsWith('/api/wallet/addresses')) return 'addresses:updated'
  // The caller's own cards feed mirrors the admin `/api/cards` → `cards:updated`
  // so a newly paired/unpaired card refreshes the Connection Map + Cards view.
  if (path.startsWith('/api/wallet/cards')) return 'cards:updated'
  // A voucher deposit arrives from an *external* service, so the stash has no
  // local mutation to invalidate off — the SSE bump is the only thing that
  // makes a freshly deposited coupon appear without a reload.
  if (path.startsWith('/api/wallet/vouchers')) return 'vouchers:updated'
  if (path.startsWith('/api/withdraw-links')) return 'withdraw-links:updated'
  // Swap status moves on the provider's side; the server emits on every
  // change (refresh, reconcile tick, payment proof).
  if (path.startsWith('/api/wallet/swaps')) return 'swaps:updated'
  // `/api/card-designs` must come *before* the `/api/cards` rule because
  // `cards`.startsWith test would otherwise claim it. Designs emit their
  // own `designs:updated` bus event; wiring them to `cards:updated` meant
  // the designs grid and the Create-Card design picker never refetched
  // after a new design was uploaded.
  if (path.startsWith('/api/card-designs')) return 'designs:updated'
  if (path.startsWith('/api/cards')) return 'cards:updated'
  if (path.startsWith('/api/settings')) return 'settings:updated'
  if (path.startsWith('/api/invoices')) return 'invoices:updated'
  if (path.startsWith('/api/users')) return 'users:updated'
  return null
}

/**
 * Module-level stale-while-revalidate cache for GETs.
 *
 * Without this, every remount of `useApi` (e.g. navigating between pages,
 * or mounting two consumers of the same endpoint simultaneously — topbar +
 * sidebar both call `useSettings` for the brand logo) triggers its own
 * independent fetch and flashes through loading state. The logo's Blossom
 * URL is stable across navigations, so the image itself is already browser-
 * cached; the flicker comes from `/api/settings` being re-requested and
 * the component spending a frame in its skeleton branch.
 *
 * Design notes:
 *   - Data is stored by URL path, but each entry records the auth context that
 *     produced it so an authenticated admin never reuses an anonymous response.
 *   - Wallet reads (`PERSISTED_PATH`) also persist to localStorage for the
 *     signed-in account, so a cold or offline launch paints the last
 *     session's data on the first authenticated render. They keep their
 *     original `fetchedAt`, so they are never "fresh": every mount still
 *     revalidates and swaps in the live payload. Everything else is
 *     memory-only.
 *   - Stale-while-revalidate semantics: cache hits render immediately with
 *     `loading=false`. Very recent hits skip background revalidation so
 *     staggered mounts of the same endpoint (common in the admin shell) do
 *     not fan out into repeated network calls. SSE/manual invalidation still
 *     forces a refetch.
 */
interface ApiCacheEntry<T = unknown> {
  data: T
  fetchedAt: number
  authKey: string
  invalidationVersion: number
}

const apiCache = new Map<string, ApiCacheEntry>()
const apiInflight = new Map<string, Promise<unknown>>()
const apiInvalidationVersions = new Map<string, number>()
const API_CACHE_INVALIDATED_EVENT = 'lawallet:api-cache-invalidated'
const API_CACHE_FRESH_MS = 5_000
let apiCacheEpoch = 0

// What the wallet needs for first paint: identity + NWC string, branding,
// addresses, remote wallets and their balances, cards, account. Remote
// wallet NWC URIs and older history pages are fetched on demand instead.
const PERSISTED_PATH =
  /^\/api\/(users\/me|settings|wallet|remote-wallets|account)(\/|\?|$)/
const NOT_PERSISTED = /\/connection-string|[?&]cursor=/
const PERSIST_STORAGE_KEY = 'lawallet-api-cache'
// Far below the ~5 MB quota, which the JWT and balance caches share.
const PERSIST_MAX_CHARS = 256_000
const PERSIST_DELAY_MS = 500
// Account whose blob is loaded into `apiCache` and gets written back.
let persistedAuthKey: string | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistPaused = false

interface PersistedApiCache {
  authKey: string
  entries: Record<string, { data: unknown; fetchedAt: number }>
}

function isPersistedPath(path: string) {
  return PERSISTED_PATH.test(path) && !NOT_PERSISTED.test(path)
}

/** Loads the account's persisted reads into `apiCache`, once per account. */
function hydratePersisted(authKey: string) {
  if (persistPaused || persistedAuthKey === authKey) return
  if (!authKey.startsWith('authenticated:')) return
  if (typeof window === 'undefined') return
  persistedAuthKey = authKey
  try {
    const raw = window.localStorage.getItem(PERSIST_STORAGE_KEY)
    const stored = raw ? (JSON.parse(raw) as PersistedApiCache) : null
    if (stored?.authKey !== authKey) return
    for (const [path, entry] of Object.entries(stored.entries)) {
      if (apiCache.get(path)?.authKey === authKey) continue
      apiCache.set(path, {
        data: entry.data,
        fetchedAt: entry.fetchedAt,
        authKey,
        invalidationVersion: getInvalidationVersion(path)
      })
    }
  } catch {
    // Corrupt or blocked storage: start cold, the network fills it in.
  }
}

/** Batches writes so a burst of mount-time fetches costs one setItem. */
function schedulePersist() {
  if (persistTimer || !persistedAuthKey) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    writePersisted()
  }, PERSIST_DELAY_MS)
}

function writePersisted() {
  const authKey = persistedAuthKey
  if (!authKey) return
  const rows = [...apiCache.entries()]
    .filter(
      ([path, entry]) =>
        entry.authKey === authKey &&
        entry.invalidationVersion === getInvalidationVersion(path) &&
        isPersistedPath(path)
    )
    .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
  const entries: PersistedApiCache['entries'] = {}
  let budget = PERSIST_MAX_CHARS
  // Newest first; whatever doesn't fit is simply fetched cold next launch.
  for (const [path, { data, fetchedAt }] of rows) {
    const size = path.length + JSON.stringify(data).length
    if (size > budget) continue
    budget -= size
    entries[path] = { data, fetchedAt }
  }
  try {
    window.localStorage.setItem(
      PERSIST_STORAGE_KEY,
      JSON.stringify({ authKey, entries } satisfies PersistedApiCache)
    )
  } catch {
    // Quota or private mode: the in-memory cache still serves this session.
  }
}

function fetchWithDedupe<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const existing = apiInflight.get(key) as Promise<T> | undefined
  if (existing) return existing

  let next: Promise<T>
  next = loader().finally(() => {
    if (apiInflight.get(key) === next) {
      apiInflight.delete(key)
    }
  })
  apiInflight.set(key, next)
  return next
}

function getInvalidationVersion(path: string) {
  return apiInvalidationVersions.get(path) ?? 0
}

function getAuthCacheKey(
  status: string,
  pubkey: string | null,
  role: string | null
) {
  if (status !== 'authenticated') return status
  return `authenticated:${pubkey ?? 'unknown'}:${role ?? 'unknown'}`
}

function getInflightKey(path: string, authKey: string) {
  return `${authKey}\n${path}`
}

function getUsableCacheEntry<T>(
  path: string,
  authKey: string
): ApiCacheEntry<T> | null {
  hydratePersisted(authKey)
  const entry = apiCache.get(path) as ApiCacheEntry<T> | undefined
  if (!entry) return null
  if (entry.authKey !== authKey) return null
  if (entry.invalidationVersion !== getInvalidationVersion(path)) return null
  return entry
}

function clearInflightForPath(path: string) {
  for (const key of apiInflight.keys()) {
    if (key.endsWith(`\n${path}`)) {
      apiInflight.delete(key)
    }
  }
}

/**
 * Invalidate every cached entry. Called by `AuthProvider.logout` so the
 * next user doesn't see the previous user's data on the first paint.
 * Kept as a named export so the auth layer can hook into it without
 * importing the whole module graph.
 */
export function clearApiCache() {
  apiCache.clear()
  apiInflight.clear()
  apiInvalidationVersions.clear()
  apiCacheEpoch += 1
  persistedAuthKey = null
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = null
  try {
    window.localStorage.removeItem(PERSIST_STORAGE_KEY)
  } catch {
    // No storage (SSR, private mode): nothing persisted to remove.
  }
}

/**
 * Keeps reads off this device while a temporary session lasts: they include
 * the wallet's NWC string, and nothing clears them if the page just reloads.
 */
export function pauseApiCachePersistence(paused: boolean) {
  if (paused) clearApiCache()
  persistPaused = paused
}

/**
 * Invalidate a single cached path. Use this after a mutation whose result
 * isn't visible in the response itself but does change a different
 * endpoint's payload (e.g. claiming a Lightning Address changes
 * /api/users/me, even though the claim hit /api/invoices/.../claim).
 * Without this, the next mount of a consumer of `path` would render with
 * stale cached data for one frame before the SSE-driven refetch swaps it.
 */
export function invalidateApiPath(path: string) {
  // Paginated and filtered readers cache under the path *with* its query
  // string, so an exact-key delete would silently miss every one of them.
  for (const key of [...apiCache.keys()]) {
    if (matchesInvalidatedPath(key, path)) apiCache.delete(key)
  }
  for (const key of [...apiInvalidationVersions.keys()]) {
    if (matchesInvalidatedPath(key, path)) {
      apiInvalidationVersions.set(key, getInvalidationVersion(key) + 1)
    }
  }
  clearInflightForPath(path)
  apiInvalidationVersions.set(path, getInvalidationVersion(path) + 1)
  schedulePersist()
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(API_CACHE_INVALIDATED_EVENT, { detail: { path } })
    )
  }
}

/**
 * True when `candidate` is the invalidated path itself or the same path
 * carrying a query string. The `?` boundary keeps `/api/cards` from
 * invalidating `/api/card-designs`.
 */
export function matchesInvalidatedPath(
  candidate: string,
  invalidated: string
): boolean {
  return candidate === invalidated || candidate.startsWith(`${invalidated}?`)
}

/**
 * Generic hook for fetching data from authenticated API endpoints.
 * Automatically refetches when:
 * - The path changes
 * - An SSE event invalidates the data (real-time updates)
 *
 * Uses the module-level `apiCache` as a synchronous initial value so that
 * repeat consumers of the same path skip the loading flash entirely.
 */
export function useApi<T>(path: string | null): UseApiResult<T> {
  const { apiClient, status, pubkey, role } = useAuth()
  const authKey = getAuthCacheKey(status, pubkey, role)
  const initialCacheEntry = path ? getUsableCacheEntry<T>(path, authKey) : null
  // Initialise from the cache synchronously. Without this, even a cache
  // hit would render one frame of `data=null / loading=true` before the
  // effect runs and the cached value is applied — defeating the point.
  const [data, setData] = useState<T | null>(
    () => initialCacheEntry?.data ?? null
  )
  // Only block with a skeleton when we have nothing to show. A cache hit
  // renders immediately; the fetch still runs in the background and
  // updates silently if the payload changed.
  const [loading, setLoading] = useState(path ? !initialCacheEntry : false)
  const [error, setError] = useState<Error | null>(null)
  const dataRef = useRef(data)
  const dataContextRef = useRef<{
    path: string | null
    authKey: string
  }>({ path, authKey })
  const fetchIdRef = useRef(0)
  const authKeyRef = useRef(authKey)
  const sseVersionRef = useRef(0)
  authKeyRef.current = authKey

  // SSE invalidation: version bumps trigger refetch
  const eventType = path ? getEventTypeForPath(path) : null
  const sseVersion = useSSEVersion(eventType)

  const fetchData = useCallback(
    async (options?: { force?: boolean }) => {
      // Wait until auth has settled — firing during the `loading` window would
      // race with the JWT becoming available and trigger a spurious no-auth
      // request. `unauthenticated` is fine: the api-client sends no
      // Authorization header, so endpoints that expose a public subset (notably
      // `/api/settings` with the community branding) can still hydrate the UI
      // shown before sign-in (e.g. the login page logo). Protected endpoints
      // simply return 401 — same behavior as before.
      if (!path || status === 'loading') {
        setLoading(false)
        return
      }

      const fetchId = ++fetchIdRef.current
      const cacheEntry = getUsableCacheEntry<T>(path, authKey)
      const hasCurrentData =
        dataContextRef.current.path === path &&
        dataContextRef.current.authKey === authKey &&
        dataRef.current !== null

      // Only show the loading skeleton when there's truly nothing to show for
      // this path. Manual invalidations delete the cache so the next request
      // refetches, but mounted consumers can keep rendering their current data.
      if (cacheEntry) {
        const cachedData = cacheEntry.data
        dataRef.current = cachedData
        dataContextRef.current = { path, authKey }
        setData(cachedData)
        setLoading(false)
      } else if (!hasCurrentData) {
        if (
          (dataContextRef.current.path !== path ||
            dataContextRef.current.authKey !== authKey) &&
          dataRef.current !== null
        ) {
          dataRef.current = null
          setData(null)
        }
        dataContextRef.current = { path, authKey }
        setLoading(true)
      } else {
        setLoading(false)
      }
      setError(null)

      const cacheIsFresh =
        cacheEntry !== null &&
        Date.now() - cacheEntry.fetchedAt < API_CACHE_FRESH_MS
      if (cacheIsFresh && !options?.force) {
        return
      }

      try {
        const requestEpoch = apiCacheEpoch
        const requestVersion = getInvalidationVersion(path)
        const requestAuthKey = authKey
        const result = await fetchWithDedupe(
          getInflightKey(path, authKey),
          () => apiClient.get<T>(path)
        )
        const responseIsCurrent =
          requestEpoch === apiCacheEpoch &&
          requestVersion === getInvalidationVersion(path) &&
          requestAuthKey === authKeyRef.current

        if (!responseIsCurrent) return
        // Keep the shared cache in the same invalidation generation as this
        // request. A newer fetch for this hook can still supersede the state
        // update below via `fetchIdRef`.
        apiCache.set(path, {
          data: result,
          fetchedAt: Date.now(),
          authKey: requestAuthKey,
          invalidationVersion: requestVersion
        })
        if (isPersistedPath(path)) schedulePersist()
        // Only update if this is still the latest fetch
        if (fetchId === fetchIdRef.current) {
          dataRef.current = result
          dataContextRef.current = { path, authKey: requestAuthKey }
          setData(result)
        }
      } catch (err) {
        // No HTTP answer (offline) with data on screen: keep showing it as
        // the last-known copy instead of swapping in an error state. The
        // wallet's offline badge says so; `online` triggers the refetch.
        const offlineWithData =
          !(err instanceof ApiClientError) && dataRef.current !== null
        if (fetchId === fetchIdRef.current && !offlineWithData) {
          setError(err instanceof Error ? err : new Error('Unknown error'))
        }
      } finally {
        if (fetchId === fetchIdRef.current) {
          setLoading(false)
        }
      }
    },
    [path, apiClient, status, authKey]
  )

  useEffect(() => {
    const force = sseVersion !== sseVersionRef.current
    sseVersionRef.current = sseVersion
    fetchData({ force })
  }, [fetchData, sseVersion])

  useEffect(() => {
    if (!path || typeof window === 'undefined') return

    const currentPath = path
    function handleInvalidation(event: Event) {
      const invalidatedPath = (event as CustomEvent<{ path?: string }>).detail
        ?.path
      if (
        invalidatedPath &&
        matchesInvalidatedPath(currentPath, invalidatedPath)
      ) {
        void fetchData({ force: true })
      }
    }

    // Back online: replace whatever was rendered from the cache.
    function handleOnline() {
      void fetchData({ force: true })
    }

    window.addEventListener(API_CACHE_INVALIDATED_EVENT, handleInvalidation)
    window.addEventListener('online', handleOnline)
    return () => {
      window.removeEventListener(
        API_CACHE_INVALIDATED_EVENT,
        handleInvalidation
      )
      window.removeEventListener('online', handleOnline)
    }
  }, [fetchData, path])

  const refetch = useCallback(() => fetchData({ force: true }), [fetchData])

  const dataIsCurrent =
    dataContextRef.current.path === path &&
    dataContextRef.current.authKey === authKey
  const visibleData = dataIsCurrent ? data : (initialCacheEntry?.data ?? null)
  const visibleLoading =
    path !== null && !dataIsCurrent && initialCacheEntry === null
      ? true
      : loading

  return {
    data: visibleData,
    loading: visibleLoading,
    error: dataIsCurrent ? error : null,
    refetch
  }
}

interface CursorPage {
  items: unknown[]
  nextCursor: string | null
}

/**
 * `useApi` for one page of a server-paged list. When a new page or a new search
 * cannot be read, `data` is the last page that was, next to `error`, so the
 * rows already on screen stay. That page carries no `nextCursor`: its cursor
 * leads to the page that just failed, which Retry asks for.
 */
export function usePageApi<T extends CursorPage>(
  path: string | null
): UseApiResult<T> {
  const { status, pubkey, role } = useAuth()
  const authKey = getAuthCacheKey(status, pubkey, role)
  const result = useApi<T>(path)
  // The account is kept with the rows: they are never shown to another one.
  const [last, setLast] = useState({ data: result.data, authKey })
  if (result.data && (result.data !== last.data || authKey !== last.authKey)) {
    setLast({ data: result.data, authKey })
  }
  const kept = useMemo(
    () => last.data && { ...last.data, nextCursor: null },
    [last.data]
  )
  if (!result.error || result.data || last.authKey !== authKey) return result
  return { ...result, data: kept }
}

/**
 * Hook for performing mutations (POST, PUT, PATCH, DELETE) with loading/error state.
 *
 * Pass `invalidates` to drop cached reads the mutation invalidates. Every path
 * given also covers its query-string variants, so a paginated list refreshes
 * without the caller enumerating cursors.
 */
export function useMutation<TInput, TOutput = void>(invalidates?: string[]) {
  const { apiClient } = useAuth()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const invalidateKey = invalidates?.join('\n') ?? ''

  const mutate = useCallback(
    async (
      method: 'post' | 'put' | 'patch' | 'del',
      path: string,
      body?: TInput,
      /** Sent with `del` only. */
      headers?: Record<string, string>
    ): Promise<TOutput> => {
      setLoading(true)
      setError(null)

      try {
        const result =
          method === 'del'
            ? await apiClient.del<TOutput>(path, headers)
            : await apiClient[method]<TOutput>(path, body)
        for (const target of invalidateKey ? invalidateKey.split('\n') : []) {
          invalidateApiPath(target)
        }
        return result
      } catch (err) {
        const error = err instanceof Error ? err : new Error('Unknown error')
        setError(error)
        throw error
      } finally {
        setLoading(false)
      }
    },
    [apiClient, invalidateKey]
  )

  return { mutate, loading, error }
}

/**
 * Append defined query params to a path. Undefined values are dropped so the
 * cache key stays stable between "no filter" and "filter cleared".
 */
export function withQuery(
  path: string,
  params: Record<string, string | number | undefined>
): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  const serialized = query.toString()
  return serialized ? `${path}?${serialized}` : path
}
