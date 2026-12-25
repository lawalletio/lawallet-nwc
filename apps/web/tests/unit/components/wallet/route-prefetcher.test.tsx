import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: 'authenticated' as 'loading' | 'unauthenticated' | 'authenticated',
  prefetch: vi.fn()
}))

vi.mock('next/navigation', () => {
  const router = { prefetch: mocks.prefetch, replace: vi.fn(), push: vi.fn() }
  return { useRouter: () => router }
})

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ status: mocks.status })
}))

import { RoutePrefetcher } from '@/components/wallet/route-prefetcher'

const MAIN_TABS = [
  '/wallet',
  '/wallet/activity',
  '/wallet/receive',
  '/wallet/send',
  '/wallet/scan',
  '/wallet/settings'
]

function setSaveData(saveData: boolean | undefined) {
  Object.defineProperty(navigator, 'connection', {
    configurable: true,
    value: saveData === undefined ? undefined : { saveData }
  })
}

const prefetched = () => mocks.prefetch.mock.calls.map(([route]) => route)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.status = 'authenticated'
  setSaveData(undefined)
})

afterEach(() => {
  setSaveData(undefined)
})

describe('RoutePrefetcher', () => {
  it('warms the main wallet tabs for a signed-in user and renders nothing', () => {
    const { container } = render(<RoutePrefetcher />)

    expect(prefetched()).toEqual(MAIN_TABS)
    expect(container).toBeEmptyDOMElement()
  })

  it.each(['loading', 'unauthenticated'] as const)(
    'prefetches nothing while the session is %s',
    status => {
      mocks.status = status

      render(<RoutePrefetcher />)

      expect(mocks.prefetch).not.toHaveBeenCalled()
    }
  )

  it('prefetches once the session becomes authenticated', () => {
    mocks.status = 'loading'
    const view = render(<RoutePrefetcher />)
    mocks.status = 'authenticated'

    view.rerender(<RoutePrefetcher />)
    view.rerender(<RoutePrefetcher />)

    expect(prefetched()).toEqual(MAIN_TABS)
  })

  it('prefetches nothing when the browser asks to save data', () => {
    setSaveData(true)

    render(<RoutePrefetcher />)

    expect(mocks.prefetch).not.toHaveBeenCalled()
  })

  it('still prefetches on a connection that does not ask to save data', () => {
    setSaveData(false)

    render(<RoutePrefetcher />)

    expect(prefetched()).toEqual(MAIN_TABS)
  })
})
