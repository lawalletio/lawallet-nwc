import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import packageJson from '@/package.json'

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: null, loading: false, error: null })
}))

import { WalletLoadingScreen } from '@/components/wallet/wallet-loading-screen'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const RECOVERY_KEY = 'lawallet-loading-recovery-at'

const reload = vi.fn<() => void>()
let online: boolean

/** Leaves the loading screen up for `ms` of a launch that never finishes. */
function stayStuckFor(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2030-01-01T12:00:00Z'))
  window.localStorage.clear()
  window.sessionStorage.clear()
  window.localStorage.setItem('lawallet-jwt', 'stored.session.token')
  window.history.replaceState({}, '', '/wallet')
  reload.mockReset()
  vi.spyOn(window.location, 'reload').mockImplementation(reload)
  online = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  window.history.replaceState({}, '', '/')
})

describe('WalletLoadingScreen', () => {
  it('shows an indeterminate progress bar and the app version for support reports', () => {
    render(<WalletLoadingScreen />)

    expect(
      screen.getByRole('progressbar', { name: 'Loading…' })
    ).toBeInTheDocument()
    expect(screen.getByText(`v${packageJson.version}`)).toBeInTheDocument()
  })

  it('reloads a signed-in wallet stuck on the loading screen and records when', () => {
    render(<WalletLoadingScreen />)

    stayStuckFor(8_999)
    expect(reload).not.toHaveBeenCalled()
    stayStuckFor(1)

    expect(reload).toHaveBeenCalledTimes(1)
    expect(window.sessionStorage.getItem(RECOVERY_KEY)).toBe(String(Date.now()))
  })

  it('does not reload again within the cooldown of a previous recovery', () => {
    window.sessionStorage.setItem(RECOVERY_KEY, String(Date.now() - 20_000))

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads once the cooldown of a previous recovery has passed', () => {
    window.sessionStorage.setItem(RECOVERY_KEY, String(Date.now() - 25_000))

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload a visitor without a stored session', () => {
    window.localStorage.removeItem('lawallet-jwt')

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).not.toHaveBeenCalled()
    expect(window.sessionStorage.getItem(RECOVERY_KEY)).toBeNull()
  })

  it('does not reload while offline, where it would only show an error page', () => {
    online = false

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).not.toHaveBeenCalled()
  })

  it('never reloads when storage is blocked, since no cooldown can be kept', () => {
    blockStorage('sessionStorage', ['getItem'])

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload pages outside the wallet', () => {
    window.history.replaceState({}, '', '/admin')

    render(<WalletLoadingScreen />)
    stayStuckFor(9_000)

    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload once the wallet finished loading', () => {
    const view = render(<WalletLoadingScreen />)

    stayStuckFor(5_000)
    view.unmount()
    stayStuckFor(10_000)

    expect(reload).not.toHaveBeenCalled()
  })
})
