'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '@/components/admin/auth-context'
import { useSSEVersion } from '@/lib/client/hooks/use-sse'

export type ActivityCategory =
  'USER' | 'ADDRESS' | 'NWC' | 'INVOICE' | 'CARD' | 'SERVER'
export type ActivityLevel = 'INFO' | 'WARN' | 'ERROR'

export interface ActivityLog {
  id: string
  createdAt: string
  category: ActivityCategory
  level: ActivityLevel
  event: string
  message: string
  reqId: string | null
  userId: string | null
  metadata: Record<string, unknown> | null
}

// Back-compat field used by the existing page; derived from createdAt so the
// table can keep rendering without changing its formatter signature.
export interface ActivityLogView extends ActivityLog {
  timestamp: string
}

export interface ActivityFilters {
  category?: ActivityCategory
  level?: ActivityLevel
  q?: string
}

export interface UseActivityResult {
  data: ActivityLogView[]
  loading: boolean
  error: Error | null
  hasMore: boolean
  loadMore: () => Promise<void>
  refetch: () => Promise<void>
}

interface ApiPage {
  items: ActivityLog[]
  nextCursor: string | null
}

interface ActivityList {
  /** The filters these rows were loaded with. */
  filterKey: string
  /** Newest first. */
  rows: ActivityLogView[]
  nextCursor: string | null
}

function buildQuery(
  filters: ActivityFilters,
  cursor: string | null,
  limit: number
): string {
  const params = new URLSearchParams()
  if (filters.category) params.set('category', filters.category)
  if (filters.level) params.set('level', filters.level)
  if (filters.q) params.set('q', filters.q)
  if (cursor) params.set('cursor', cursor)
  params.set('limit', String(limit))
  return params.toString()
}

function toView(log: ActivityLog): ActivityLogView {
  return { ...log, timestamp: log.createdAt }
}

const PAGE_SIZE = 20

/**
 * Lays a freshly fetched first page over the loaded list: its rows on top,
 * the older pages already loaded kept below with their cursor.
 */
function mergeFirstPage(prev: ActivityList, fresh: ActivityList): ActivityList {
  const oldest = fresh.rows.at(-1)
  const at =
    oldest && prev.filterKey === fresh.filterKey
      ? prev.rows.findIndex(row => row.id === oldest.id)
      : -1
  // The fresh page does not reach the loaded rows: nothing loaded yet, other
  // filters, or more than a page arrived since the last load (a reconnect).
  // Keeping the old rows would leave a hole above them, so the list starts
  // over.
  if (at === -1) return fresh
  return { ...prev, rows: [...fresh.rows, ...prev.rows.slice(at + 1)] }
}

/**
 * Cursor-paginated activity feed for the admin dashboard. The first page
 * loads on mount (and reloads when filters change) and `loadMore` appends
 * the next cursor. Subscribes to the `activity:new` SSE event and refetches
 * the first page when one arrives, merging it into the list so new rows show
 * up live without dropping the pages already loaded.
 */
export function useActivity(filters: ActivityFilters = {}): UseActivityResult {
  const { apiClient, status } = useAuth()
  // Serialize the filters object into a stable key so the fetch effect
  // re-runs when filter values change (not on every render).
  const filterKey = `${filters.category ?? ''}|${filters.level ?? ''}|${filters.q ?? ''}`

  const [list, setList] = useState<ActivityList>({
    filterKey,
    rows: [],
    nextCursor: null
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const fetchIdRef = useRef(0)

  const sseVersion = useSSEVersion('activity:new')

  const fetchFirstPage = useCallback(async () => {
    if (status === 'loading' || status === 'unauthenticated') {
      setLoading(false)
      return
    }
    const id = ++fetchIdRef.current
    setLoading(true)
    setError(null)
    try {
      const qs = buildQuery(filters, null, PAGE_SIZE)
      const page = await apiClient.get<ApiPage>(`/api/activity?${qs}`)
      if (id !== fetchIdRef.current) return
      const fresh: ActivityList = {
        filterKey,
        rows: page.items.map(toView),
        nextCursor: page.nextCursor
      }
      setList(prev => mergeFirstPage(prev, fresh))
    } catch (err) {
      if (id !== fetchIdRef.current) return
      setError(
        err instanceof Error ? err : new Error('Failed to load activity')
      )
    } finally {
      if (id === fetchIdRef.current) setLoading(false)
    }
    // apiClient identity changes on every render through useAuth; we key the
    // effect by filterKey + status instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, filterKey])

  const loadMore = useCallback(async () => {
    const cursor = list.nextCursor
    if (!cursor || loading) return
    setLoading(true)
    try {
      const qs = buildQuery(filters, cursor, PAGE_SIZE)
      const page = await apiClient.get<ApiPage>(`/api/activity?${qs}`)
      const older = page.items.map(toView)
      // Appended only if the list is still the one this page continues: the
      // filters may have changed, or a refresh may have started it over,
      // while the request was in flight.
      setList(prev =>
        prev.filterKey !== filterKey || prev.nextCursor !== cursor
          ? prev
          : {
              ...prev,
              rows: [...prev.rows, ...older],
              nextCursor: page.nextCursor
            }
      )
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to load more'))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.nextCursor, loading, filterKey])

  useEffect(() => {
    fetchFirstPage()
  }, [fetchFirstPage])

  // When a new activity arrives via SSE, refetch the first page so we pick up
  // the new row regardless of filter. Cheap (20 rows), and the server keeps
  // deciding which rows match the filters; `mergeFirstPage` keeps the pages
  // loaded so far.
  useEffect(() => {
    if (sseVersion === 0) return
    fetchFirstPage()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sseVersion])

  return {
    data: list.rows,
    loading,
    error,
    hasMore: !!list.nextCursor,
    loadMore,
    refetch: fetchFirstPage
  }
}
