import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  useRecentOnboarding,
  useRecentTransactions,
  useSystemStatus,
  useTotalUsers,
  useVolume
} from '@/lib/client/hooks/use-home-stats'

const COUNTS = '/api/lightning-addresses/counts'

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('useTotalUsers', () => {
  it('exposes the lightning address totals as the user count', async () => {
    const counts = { total: 12, withNWC: 9, withoutNWC: 3 }
    const seen = respond('get', COUNTS, counts)

    const { result } = renderHook(() => useTotalUsers())

    await waitFor(() => expect(result.current.data).toEqual(counts))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen.map(r => r.path)).toEqual([COUNTS])
  })

  it('exposes an error and no count when the server refuses', async () => {
    respondError('get', COUNTS, 403)

    const { result } = renderHook(() => useTotalUsers())

    await waitFor(() =>
      expect(result.current.error).toMatchObject({ status: 403 })
    )
    expect(result.current.data).toBeNull()
  })
})

describe('dashboard feeds without a backend yet', () => {
  it('report settled, empty data so the dashboard shows zeros instead of a spinner or an error', () => {
    const { result } = renderHook(() => ({
      onboarding: useRecentOnboarding(),
      transactions: useRecentTransactions(),
      status: useSystemStatus(),
      volume: useVolume()
    }))

    expect(result.current).toEqual({
      onboarding: { data: [], loading: false, error: null },
      transactions: { data: [], loading: false, error: null },
      status: {
        data: { status: 'OK', lastIncident: 'No recent incidents' },
        loading: false,
        error: null
      },
      volume: { data: { total: 0 }, loading: false, error: null }
    })
  })
})
