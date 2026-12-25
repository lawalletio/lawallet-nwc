import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { ClaimCelebration } from '@/components/wallet/withdraw/claim-celebration'
import { setClaimSoundMuted } from '@/lib/client/claim-sound'

type Props = Parameters<typeof ClaimCelebration>[0]

const METER = 'Balance filling with claimed sats'

function show(overrides: Partial<Props> = {}) {
  const props: Props = {
    phase: 'celebrate',
    amountSats: 1000,
    settled: true,
    snapshot: 4000,
    captured: true,
    liveBalance: 4000,
    onDone: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides
  }
  return { props, ...render(<ClaimCelebration {...props} />) }
}

/** The user's motion preference, switchable while the screen is open. */
function motionPreference(reduced: boolean) {
  const listeners = new Set<() => void>()
  const query = {
    matches: reduced,
    addEventListener: (_: string, listener: () => void) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) =>
      listeners.delete(listener)
  }
  vi.spyOn(window, 'matchMedia').mockReturnValue(query as never)
  return {
    set(next: boolean) {
      query.matches = next
      listeners.forEach(listener => listener())
    }
  }
}

function fill() {
  return screen
    .getByRole('meter', { name: METER })
    .getAttribute('aria-valuenow')
}

beforeEach(() => {
  // The chest artwork is not served here: the screen must work without it.
  server.use(
    http.get(
      '*/animations/treasure-chest.lottie',
      () => new HttpResponse(null, { status: 404 })
    )
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  setClaimSoundMuted(false)
})

describe('ClaimCelebration · while the claim is in flight', () => {
  it('says the claim is being made and holds the balance where it was', () => {
    motionPreference(true)
    show({ phase: 'charging', settled: false })

    expect(
      screen.getByRole('heading', { name: 'Opening the treasure' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('Calling 1,000 sats down the lightning.')
    ).toBeInTheDocument()
    expect(screen.getByText('Listening for the payment')).toBeInTheDocument()
    expect(screen.getByText('Holding')).toBeInTheDocument()
    expect(screen.getByText('4,000')).toBeInTheDocument()
    expect(fill()).toBe('0')
    // Nothing has been received yet, so nothing can be collected.
    expect(screen.queryByRole('button', { name: 'Collect' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
  })

  it('lets the user step back out without finishing the flow', async () => {
    const user = userEvent.setup()
    motionPreference(true)
    const { props } = show({ phase: 'charging', settled: false })

    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(props.onDismiss).toHaveBeenCalledTimes(1)
    expect(props.onDone).not.toHaveBeenCalled()
  })

  it('says the balance is syncing when the wallet has not reported one', () => {
    motionPreference(true)
    show({ phase: 'charging', settled: false, liveBalance: null })

    expect(screen.getByText('Syncing')).toBeInTheDocument()
  })
})

describe('ClaimCelebration · once the claim is in (reduced motion)', () => {
  beforeEach(() => {
    motionPreference(true)
  })

  it('shows the settled sats added to the balance straight away', () => {
    show()

    expect(
      screen.getByRole('heading', { name: 'You won.' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('1,000 sats landed in your wallet.')
    ).toBeInTheDocument()
    expect(screen.getByText('5,000')).toBeInTheDocument()
    expect(screen.getByText('+1,000 sats')).toBeInTheDocument()
    expect(screen.getByText('Before 4,000')).toBeInTheDocument()
    expect(screen.getByText('Claimed +1,000')).toBeInTheDocument()
    expect(fill()).toBe('100')
  })

  it('does not add sats that have not arrived yet to the balance', () => {
    show({ settled: false })

    expect(
      screen.getByRole('heading', { name: 'Prize on its way' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        "The claim is in. They'll join your balance once the sender pays."
      )
    ).toBeInTheDocument()
    expect(screen.getByText('1,000 sats are on the way.')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
    expect(screen.getByText('4,000')).toBeInTheDocument()
    expect(screen.queryByText('5,000')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'You won.' })).toBeNull()
  })

  it('keeps the balance it showed even if the wallet reports the deposit meanwhile', () => {
    const { props, rerender } = show({ snapshot: null, liveBalance: 5000 })
    expect(screen.getByText('5,000')).toBeInTheDocument()

    rerender(<ClaimCelebration {...props} liveBalance={6000} />)

    expect(screen.getByText('5,000')).toBeInTheDocument()
    expect(screen.queryByText('6,000')).toBeNull()
  })

  it('shows no balance figures when the balance was never known', () => {
    show({ snapshot: null, liveBalance: null })

    expect(screen.getByText('Syncing')).toBeInTheDocument()
    expect(screen.queryByText(/^Before /)).toBeNull()
    expect(screen.getByText('+1,000 sats')).toBeInTheDocument()
  })

  it.each(['Collect', 'Close'])('finishes the flow from %s', async name => {
    const user = userEvent.setup()
    const { props } = show()

    await user.click(screen.getByRole('button', { name }))

    expect(props.onDone).toHaveBeenCalledTimes(1)
    expect(props.onDismiss).not.toHaveBeenCalled()
  })

  it('offers a replay only in the developer preview', () => {
    const { props, rerender } = show()
    expect(screen.queryByRole('button', { name: 'Replay' })).toBeNull()

    rerender(<ClaimCelebration {...props} canReplay />)

    expect(screen.getByRole('button', { name: 'Replay' })).toBeInTheDocument()
  })

  it('remembers that the sound was muted', async () => {
    const user = userEvent.setup()
    const { unmount } = show()

    const mute = screen.getByRole('button', { name: 'Mute claim sound' })
    expect(mute).toHaveAttribute('aria-pressed', 'false')
    await user.click(mute)

    expect(
      screen.getByRole('button', { name: 'Unmute claim sound' })
    ).toHaveAttribute('aria-pressed', 'true')

    unmount()
    show()

    expect(
      screen.getByRole('button', { name: 'Unmute claim sound' })
    ).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('ClaimCelebration · the animated count', () => {
  // Clicks here go through fireEvent: userEvent waits on a real timeout.
  function useAnimationClock() {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'performance'
      ]
    })
  }

  /** In steps, so each state change is rendered before time moves on. */
  function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      act(() => {
        vi.advanceTimersByTime(100)
      })
    }
  }

  it('counts from the old balance up to the new one even when the chest never loads', () => {
    useAnimationClock()
    motionPreference(false)
    const vibrate = vi.fn()
    vi.stubGlobal('navigator', Object.assign(navigator, { vibrate }))
    show()

    // The chest has not started: the balance is still the one before.
    expect(screen.getByText('4,000')).toBeInTheDocument()
    expect(fill()).toBe('74')
    expect(screen.queryByText('+1,000 sats')).toBeNull()

    // Mid-count, part of the sats are in.
    advance(1500 + 2000)
    const midway = Number(
      screen.getByText(/^4,\d{3}$/).textContent?.replace(',', '')
    )
    expect(midway).toBeGreaterThan(4000)
    expect(midway).toBeLessThan(5000)

    advance(5000)

    expect(screen.getByText('5,000')).toBeInTheDocument()
    expect(screen.getByText('+1,000 sats')).toBeInTheDocument()
    expect(fill()).toBe('100')
    expect(vibrate).toHaveBeenCalledTimes(1)
    Reflect.deleteProperty(navigator, 'vibrate')
  })

  it('leaves the balance alone while counting sats that have not settled', () => {
    useAnimationClock()
    motionPreference(false)
    show({ settled: false })

    advance(1500 + 2000)
    expect(screen.getByText('4,000')).toBeInTheDocument()

    advance(5000)
    expect(screen.getByText('4,000')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
    expect(screen.queryByText('5,000')).toBeNull()
  })

  it('plays the count again from the start on replay', () => {
    useAnimationClock()
    motionPreference(false)
    show({ canReplay: true })
    advance(1500 + 5000)
    expect(screen.getByText('5,000')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Replay' }))

    expect(screen.getByText('4,000')).toBeInTheDocument()
    expect(fill()).toBe('74')

    advance(1500 + 5000)
    expect(screen.getByText('5,000')).toBeInTheDocument()
  })

  it('plays again when the sound is switched back on', () => {
    useAnimationClock()
    motionPreference(false)
    show()
    advance(1500 + 5000)

    fireEvent.click(screen.getByRole('button', { name: 'Mute claim sound' }))
    // Muting only silences it: the result stays on screen.
    expect(screen.getByText('5,000')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Unmute claim sound' }))
    expect(screen.getByText('4,000')).toBeInTheDocument()

    advance(1500 + 5000)
    expect(screen.getByText('5,000')).toBeInTheDocument()
  })

  it('jumps to the result when the user turns reduced motion on mid-count', () => {
    useAnimationClock()
    const motion = motionPreference(false)
    show()
    advance(1500 + 500)
    expect(screen.queryByText('+1,000 sats')).toBeNull()

    act(() => motion.set(true))

    expect(screen.getByText('5,000')).toBeInTheDocument()
    expect(screen.getByText('+1,000 sats')).toBeInTheDocument()
    expect(fill()).toBe('100')
  })
})
