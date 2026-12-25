import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient: { get }, status: 'authenticated' })
}))

import {
  useActivity,
  type ActivityCategory,
  type ActivityFilters,
  type ActivityLog
} from '@/lib/client/hooks/use-activity'
import { bumpSSEVersions } from '@/lib/client/hooks/use-sse'

function row(id: string, category: ActivityCategory = 'CARD'): ActivityLog {
  return {
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    category,
    level: 'INFO',
    event: 'test',
    message: id,
    reqId: null,
    userId: null,
    metadata: null
  }
}

const rows = (prefix: string, count: number, category?: ActivityCategory) =>
  Array.from({ length: count }, (_, i) => row(`${prefix}${i + 1}`, category))

// The log as the server holds it, newest first. `get` pages through it the
// way `/api/activity` does: the cursor is the id of the last row returned.
let log: ActivityLog[] = []
// While set, a "load older" request answers only once it resolves.
let holdOlder: Promise<void> | null = null

beforeEach(() => {
  log = []
  holdOlder = null
  get.mockReset()
  get.mockImplementation(async (url: string) => {
    const params = new URL(url, 'http://localhost').searchParams
    const category = params.get('category')
    const cursor = params.get('cursor')
    const limit = Number(params.get('limit'))
    const matching = log.filter(r => !category || r.category === category)
    const start = cursor ? matching.findIndex(r => r.id === cursor) + 1 : 0
    const items = matching.slice(start, start + limit)
    const page = {
      items,
      nextCursor: matching.length > start + limit ? items.at(-1)!.id : null
    }
    if (cursor && holdOlder) await holdOlder
    return page
  })
})

function mount(filters: ActivityFilters = {}) {
  return renderHook((props: ActivityFilters) => useActivity(props), {
    initialProps: filters
  })
}

const idsOf = (result: { current: ReturnType<typeof useActivity> }) =>
  result.current.data.map(r => r.id)
const names = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`)

describe('useActivity', () => {
  it('keeps the loaded pages when a live refresh arrives', async () => {
    log = rows('r', 45)
    const { result } = mount()
    await act(async () => {})
    await act(async () => result.current.loadMore())
    expect(idsOf(result)).toEqual(names('r', 1, 40))

    log = [row('new'), ...log]
    await act(async () => bumpSSEVersions(['activity:new']))

    // The new row once, on top; page two still there.
    expect(idsOf(result)).toEqual(['new', ...names('r', 1, 40)])
    expect(result.current.hasMore).toBe(true)

    // The cursor still continues from the last loaded row.
    await act(async () => result.current.loadMore())
    expect(idsOf(result)).toEqual(['new', ...names('r', 1, 45)])
    expect(result.current.hasMore).toBe(false)
  })

  it('drops a loadMore that resolves after the filters changed', async () => {
    log = [...rows('user', 3, 'USER'), ...rows('card', 30, 'CARD')]
    const { result, rerender } = mount({ category: 'CARD' })
    await act(async () => {})
    expect(idsOf(result)).toEqual(names('card', 1, 20))

    let release = () => {}
    holdOlder = new Promise<void>(resolve => {
      release = resolve
    })
    let older = Promise.resolve()
    act(() => {
      older = result.current.loadMore()
    })

    rerender({ category: 'USER' })
    await act(async () => {})
    expect(idsOf(result)).toEqual(names('user', 1, 3))

    await act(async () => {
      release()
      await older
    })
    expect(idsOf(result)).toEqual(names('user', 1, 3))
    expect(result.current.hasMore).toBe(false)
  })

  it('appends a loadMore that resolves after a live refresh', async () => {
    log = rows('r', 30)
    const { result } = mount()
    await act(async () => {})

    let release = () => {}
    holdOlder = new Promise<void>(resolve => {
      release = resolve
    })
    let older = Promise.resolve()
    act(() => {
      older = result.current.loadMore()
    })

    log = [row('new'), ...log]
    await act(async () => bumpSSEVersions(['activity:new']))
    expect(idsOf(result)).toEqual(['new', ...names('r', 1, 20)])

    await act(async () => {
      release()
      await older
    })
    expect(idsOf(result)).toEqual(['new', ...names('r', 1, 30)])
  })

  it('starts over when more than a page arrived since the last load', async () => {
    log = rows('r', 30)
    const { result } = mount()
    await act(async () => {})
    await act(async () => result.current.loadMore())
    expect(idsOf(result)).toHaveLength(30)

    // 25 new rows: the first page no longer reaches the loaded ones, so
    // keeping them would leave a hole of five rows above them.
    log = [...rows('new', 25), ...log]
    await act(async () => bumpSSEVersions(['activity:new']))

    expect(idsOf(result)).toEqual(names('new', 1, 20))
    expect(result.current.hasMore).toBe(true)
  })
})
