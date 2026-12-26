'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReceiptText, TriangleAlert, Wallet } from 'lucide-react'
import { useApi } from '@/lib/client/hooks/use-api'
import { resolveUserNwc } from '@/lib/client/wallet-nwc'
import { useWalletNwcTransactions } from '@/components/wallet/nwc-provider'
import { listTransactions, type NwcTransaction } from '@/lib/client/nwc'
import { nwcCacheKey } from '@/lib/client/cache/key'
import { readRecent, upsertMany } from '@/lib/client/cache/activity-cache'
import { ScreenHeader } from '@/components/wallet/shared/screen-header'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import { TransactionRow } from '@/components/wallet/shared/transaction-row'
import { Spinner } from '@/components/ui/spinner'
import {
  activityDetailHref,
  demoActivityTransactions
} from '@/lib/client/activity-detail'
import { useLocale, useT, type Dict } from '@/lib/client/i18n'
import { nwcErrorText } from '@/lib/client/i18n/errors'
import { cn } from '@/lib/utils'

/** Day groups rendered eagerly before `content-visibility` kicks in. */
const EAGER_GROUPS = 2

const PAGE_SIZE = 25

interface UserMeResponse {
  effectiveNwcString: string | null
  nwcString: string
}

export function ActivityScreen() {
  const { data: me } = useApi<UserMeResponse>('/api/users/me')
  const nwcString = resolveUserNwc(me)
  // One history per wallet: another connection starts from nothing.
  return <WalletActivity key={nwcString} nwcString={nwcString} />
}

function WalletActivity({ nwcString }: { nwcString: string | null }) {
  const t = useT()
  const locale = useLocale()

  // Reuse the layout provider's connection so an inbound payment refreshes
  // the list in real-time without spinning up a second relay connection.
  const [refreshKey, setRefreshKey] = useState(0)
  useWalletNwcTransactions(() => setRefreshKey(k => k + 1))

  const [transactions, setTransactions] = useState<NwcTransaction[]>([])
  const [loadingInitial, setLoadingInitial] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const [tab, setTab] = useState<'all' | 'transfers'>('all')

  // Latest in-flight fetch token. Each fetch increments this so a stale
  // response (e.g. user changed wallets mid-flight) can be discarded.
  const fetchIdRef = useRef(0)
  // Guard double-fires from the IntersectionObserver while a request is
  // already in flight — `loadingMore` state isn't enough on its own
  // because state updates are async.
  const fetchingRef = useRef(false)
  // Whether the first page was already asked for again since it last failed.
  const retriedRef = useRef(false)

  // Initial / refresh fetch — hydrate from the IDB cache first so the
  // list paints instantly, then fire the live fetch in parallel and
  // merge results back into both state and storage.
  useEffect(() => {
    if (!nwcString) {
      setTransactions([])
      setHasMore(false)
      setError(null)
      setLoadingInitial(false)
      return
    }
    const id = ++fetchIdRef.current
    let cancelled = false
    fetchingRef.current = true
    setLoadingInitial(true)
    setError(null)

    const cacheKey = nwcCacheKey(nwcString)

    // Cache hydration runs in parallel with the network fetch. Whichever
    // resolves first paints; cache hits typically win the race.
    readRecent(cacheKey, PAGE_SIZE).then(cached => {
      if (cancelled || id !== fetchIdRef.current) return
      if (cached.length > 0) {
        setTransactions(prev => mergeNewerFirst(prev, cached))
        // Don't promise we have more cached pages — only the live fetch
        // can confirm that. Keep `hasMore` as-is until the network
        // response arrives.
      }
    })

    listTransactions(nwcString, { limit: PAGE_SIZE })
      .then(list => {
        if (cancelled || id !== fetchIdRef.current) return
        setTransactions(prev => mergeNewerFirst(prev, list))
        setHasMore(list.length >= PAGE_SIZE)
        retriedRef.current = false
        upsertMany(cacheKey, list)
      })
      .catch(err => {
        if (cancelled || id !== fetchIdRef.current) return
        setError(err instanceof Error ? err : new Error(t.activity.loadFailed))
        // The wallet didn't say where its history ends, so cached rows stay
        // open-ended and paging can resume.
        setHasMore(true)
      })
      .finally(() => {
        if (cancelled || id !== fetchIdRef.current) return
        setLoadingInitial(false)
        fetchingRef.current = false
      })
    return () => {
      cancelled = true
    }
    // `t` is only read for an error message; including it would refetch on a
    // language change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nwcString, refreshKey])

  const loadMore = useCallback(async () => {
    if (!nwcString) return
    if (fetchingRef.current) return
    if (!hasMore) return
    if (transactions.length === 0) return

    fetchingRef.current = true
    setLoadingMore(true)
    const id = fetchIdRef.current
    try {
      const oldest = transactions[transactions.length - 1]
      // NWC `until` is in Unix seconds; our `createdAt` is ms. Subtract 1s
      // so the cursor is exclusive and we don't refetch the seam tx.
      const until = Math.floor(oldest.createdAt / 1000) - 1
      const next = await listTransactions(nwcString, {
        limit: PAGE_SIZE,
        until
      })
      if (id !== fetchIdRef.current) return
      setTransactions(prev => {
        // Defensive de-dupe by paymentHash in case the wallet returns the
        // boundary tx anyway (some implementations treat `until` as
        // inclusive).
        const seen = new Set(prev.map(t => t.paymentHash))
        const fresh = next.filter(t => !seen.has(t.paymentHash))
        return [...prev, ...fresh]
      })
      setHasMore(next.length >= PAGE_SIZE)
      // Persist deeper history so a reload paints with everything the
      // user has paged through (capped per-wallet inside the cache).
      upsertMany(nwcCacheKey(nwcString), next)
      // The wallet answers again, so get the newest page that failed before.
      // Once: if that keeps failing, each retry would reopen the list and page
      // it to the end again.
      if (error && !retriedRef.current) {
        retriedRef.current = true
        setRefreshKey(k => k + 1)
      }
    } catch (err) {
      if (id !== fetchIdRef.current) return
      setError(
        err instanceof Error ? err : new Error(t.activity.loadMoreFailed)
      )
      setHasMore(false)
    } finally {
      if (id === fetchIdRef.current) {
        setLoadingMore(false)
      }
      fetchingRef.current = false
    }
  }, [nwcString, hasMore, transactions, error, t])

  const [previewTxs, setPreviewTxs] = useState<NwcTransaction[]>([])
  useEffect(() => {
    setPreviewTxs(demoActivityTransactions())
  }, [])

  const filtered = useMemo(
    () =>
      transactions.filter(tx =>
        tab === 'transfers' ? tx.type === 'outgoing' : true
      ),
    [transactions, tab]
  )
  const rows = previewTxs.length > 0 ? previewTxs : filtered
  const groups = useMemo(() => groupByDay(rows, t, locale), [rows, t, locale])

  return (
    <div className="flex flex-1 flex-col pb-36">
      <ScreenHeader title={t.activity.title} />

      <main className="flex flex-1 flex-col gap-6 px-4 pt-2">
        {/* The kit's segmented pill, as CurrencyToggle: the active segment
            takes the tone. */}
        <div className="lw-inset flex w-fit gap-1 rounded-pill p-1">
          <Tab active={tab === 'all'} onClick={() => setTab('all')}>
            {t.activity.all}
          </Tab>
          <button
            type="button"
            disabled
            aria-disabled
            className={cn(TAB, 'cursor-not-allowed text-subtle')}
          >
            {t.activity.transfers}
          </button>
        </div>

        <Body
          nwcString={nwcString}
          loadingInitial={loadingInitial}
          loadingMore={loadingMore}
          hasMore={hasMore}
          error={error}
          groups={groups}
          onLoadMore={loadMore}
        />
      </main>

      <NavTabbar />
    </div>
  )
}

const TAB =
  'flex h-9 items-center rounded-pill px-4 text-[13.5px] font-semibold transition-colors'

function Tab({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        TAB,
        active
          ? 'bg-primary/24 text-foreground inset-ring inset-ring-primary/50'
          : 'text-muted-foreground hover:text-foreground'
      )}
    >
      {children}
    </button>
  )
}

function Body({
  nwcString,
  loadingInitial,
  loadingMore,
  hasMore,
  error,
  groups,
  onLoadMore
}: {
  nwcString: string | null
  loadingInitial: boolean
  loadingMore: boolean
  hasMore: boolean
  error: Error | null
  groups: { label: string; items: NwcTransaction[] }[]
  onLoadMore: () => void
}) {
  const t = useT()
  if (!nwcString && groups.length === 0) {
    return <Notice icon={<Wallet />}>{t.activity.connectWallet}</Notice>
  }
  if (loadingInitial && groups.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner size={16} />
        {t.activity.loading}
      </div>
    )
  }
  if (error && groups.length === 0) {
    return (
      <Notice icon={<TriangleAlert />} danger>
        {nwcErrorText(t, error)}
      </Notice>
    )
  }
  if (groups.length === 0) {
    return <Notice icon={<ReceiptText />}>{t.activity.empty}</Notice>
  }

  return (
    <div className="flex flex-col gap-6">
      {groups.map((group, index) => (
        <section
          key={group.label}
          // Off-screen day groups skip layout/paint until scrolled near;
          // `auto` remembers each group's real height once rendered. The
          // first groups stay eager so their stagger-in plays on mount
          // rather than when a skipped section first becomes visible.
          className={cn(
            'flex flex-col gap-2',
            index >= EAGER_GROUPS &&
              '[contain-intrinsic-size:auto_0_auto_320px] [content-visibility:auto]'
          )}
        >
          <h2 className="lw-label px-2">{group.label}</h2>
          {/* Rows sit on the page's light, as on the wallet home; the row
              brings its own hover and press surface. */}
          <div className="stagger-in -mx-1 flex flex-col gap-0.5">
            {group.items.map((tx, i) => (
              <TransactionRow
                key={tx.paymentHash || `${tx.createdAt}-${i}`}
                tx={tx}
                href={
                  tx.paymentHash
                    ? activityDetailHref(tx.paymentHash)
                    : undefined
                }
              />
            ))}
          </div>
        </section>
      ))}

      {hasMore && (
        <InfiniteSentinel onIntersect={onLoadMore} loading={loadingMore} />
      )}
      {!hasMore && !error && groups.length > 0 && (
        <p className="py-4 text-center text-[13px] text-subtle">
          {t.activity.end}
        </p>
      )}
      {error && groups.length > 0 && (
        <p className="flex items-center justify-center gap-1.5 py-2 text-center text-[13px] text-danger">
          <TriangleAlert className="size-3.5 shrink-0" />
          {nwcErrorText(t, error)}
        </p>
      )}
    </div>
  )
}

/** A centred state of the list: nothing connected, nothing yet, or an error. */
function Notice({
  icon,
  danger = false,
  children
}: {
  icon: React.ReactNode
  danger?: boolean
  children: React.ReactNode
}) {
  return (
    <div className="animate-fade flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <span
        aria-hidden
        className={cn(
          'flex size-14 items-center justify-center rounded-full [&_svg]:size-6',
          danger ? 'bg-danger/14 text-danger' : 'bg-white/8 text-foreground'
        )}
      >
        {icon}
      </span>
      <p
        className={cn(
          'max-w-64 text-[15px] leading-relaxed',
          danger ? 'text-danger' : 'text-muted-foreground'
        )}
      >
        {children}
      </p>
    </div>
  )
}

/**
 * Bottom-of-list sentinel that triggers `onIntersect` whenever it scrolls
 * into view. We pad it with a generous root margin so the next page is
 * already in flight by the time the user reaches the visible items —
 * keeps the scroll feeling continuous on a fast wrist-flick.
 */
function InfiniteSentinel({
  onIntersect,
  loading
}: {
  onIntersect: () => void
  loading: boolean
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const onIntersectRef = useRef(onIntersect)
  useEffect(() => {
    onIntersectRef.current = onIntersect
  }, [onIntersect])

  useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) onIntersectRef.current()
        }
      },
      { root: null, rootMargin: '480px 0px', threshold: 0 }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={ref}
      className="flex items-center justify-center py-6 text-sm text-muted-foreground"
    >
      {loading ? (
        <span className="inline-flex items-center gap-2">
          <Spinner size={16} />
          {t.activity.loadingMore}
        </span>
      ) : (
        <span className="opacity-0">{t.activity.loadMore}</span>
      )}
    </div>
  )
}

/**
 * Merges a freshly-fetched page into an existing in-memory list,
 * deduping by `paymentHash` and re-sorting newest-first. Used both when
 * cache hydration races the live fetch and when a notification adds a
 * single new tx to the visible list.
 */
function mergeNewerFirst(
  current: NwcTransaction[],
  incoming: NwcTransaction[]
): NwcTransaction[] {
  if (incoming.length === 0) return current
  if (current.length === 0) {
    return [...incoming].sort((a, b) => b.createdAt - a.createdAt)
  }
  const seen = new Map<string, NwcTransaction>()
  for (const tx of current) seen.set(tx.paymentHash, tx)
  for (const tx of incoming) seen.set(tx.paymentHash, tx) // incoming wins on conflict
  return Array.from(seen.values()).sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Buckets transactions into Today / Yesterday / longer-form date headers,
 * preserving the input order (which `listTransactions` returns most-recent-
 * first). Empty buckets are dropped.
 */
function groupByDay(transactions: NwcTransaction[], t: Dict, locale: string) {
  const out: { label: string; items: NwcTransaction[] }[] = []
  let currentLabel: string | null = null
  for (const tx of transactions) {
    const ts = tx.settledAt ?? tx.createdAt
    const label = labelForTimestamp(ts, t, locale)
    if (label !== currentLabel) {
      out.push({ label, items: [] })
      currentLabel = label
    }
    out[out.length - 1].items.push(tx)
  }
  return out
}

function labelForTimestamp(ms: number, t: Dict, locale: string): string {
  const d = new Date(ms)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (sameDay(d, today)) return t.activity.today
  if (sameDay(d, yesterday)) return t.activity.yesterday
  const diffMs = today.getTime() - d.getTime()
  if (diffMs < 7 * 24 * 60 * 60 * 1000) {
    return d.toLocaleDateString(locale, { weekday: 'long' })
  }
  return d.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  })
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}
