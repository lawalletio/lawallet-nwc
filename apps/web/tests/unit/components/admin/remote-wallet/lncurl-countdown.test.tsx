import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { LncurlCountdown } from '@/components/admin/remote-wallet/lncurl-countdown'

const SECOND = 1000
const HOUR = 3_600_000
const DESTROYED = 'Out of sats — destroyed'

/** The countdown as read on screen, e.g. `01 days 00 hrs 00 min 00 sec`. */
function clock() {
  return ['days', 'hrs', 'min', 'sec']
    .map(unit => {
      const value = screen.getByText(unit).parentElement?.textContent ?? ''
      return `${value.replace(unit, '')} ${unit}`
    })
    .join(' ')
}

async function elapse(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('LncurlCountdown', () => {
  it('shows no countdown while the balance is unknown', () => {
    render(<LncurlCountdown balanceSats={null} />)

    expect(screen.getByText('Self-destructs in')).toBeInTheDocument()
    expect(screen.queryByText('days')).toBeNull()
    expect(screen.queryByText(DESTROYED)).toBeNull()
  })

  it('gives the wallet four hours of life per sat', () => {
    render(<LncurlCountdown balanceSats={6} />)

    expect(clock()).toBe('01 days 00 hrs 00 min 00 sec')
  })

  it('counts down every second', async () => {
    render(<LncurlCountdown balanceSats={6} />)

    await elapse(SECOND)
    expect(clock()).toBe('00 days 23 hrs 59 min 59 sec')

    await elapse(59 * SECOND)
    expect(clock()).toBe('00 days 23 hrs 59 min 00 sec')
  })

  // The wallet page renders this for ACTIVE wallets only, and a new one starts
  // empty with a free first hour to fund it. Zero sats is read as the end.
  it.fails('does not call a new, still empty wallet destroyed', () => {
    render(<LncurlCountdown balanceSats={0} />)

    expect(screen.queryByText(DESTROYED)).toBeNull()
  })

  it('turns into the destroyed notice the moment the time runs out', async () => {
    render(<LncurlCountdown balanceSats={1} />)

    await elapse(4 * HOUR - SECOND)
    expect(clock()).toBe('00 days 00 hrs 00 min 01 sec')

    await elapse(SECOND)
    expect(screen.getByText(DESTROYED)).toBeInTheDocument()
    expect(screen.queryByText('sec')).toBeNull()
  })

  it('restarts from the new balance after a top-up', async () => {
    const { rerender } = render(<LncurlCountdown balanceSats={1} />)
    await elapse(HOUR)
    expect(clock()).toBe('00 days 03 hrs 00 min 00 sec')

    rerender(<LncurlCountdown balanceSats={3} />)

    expect(clock()).toBe('00 days 12 hrs 00 min 00 sec')
  })

  it('keeps counting when a balance refresh brings the same value', async () => {
    const { rerender } = render(<LncurlCountdown balanceSats={1} />)
    await elapse(HOUR)

    rerender(<LncurlCountdown balanceSats={1} />)

    expect(clock()).toBe('00 days 03 hrs 00 min 00 sec')
  })

  it('drops the countdown when the balance can no longer be read', async () => {
    const { rerender } = render(<LncurlCountdown balanceSats={6} />)
    await elapse(SECOND)

    rerender(<LncurlCountdown balanceSats={null} />)

    expect(screen.queryByText('days')).toBeNull()
    expect(screen.queryByText(DESTROYED)).toBeNull()
  })

  it('always states what the wallet costs and that destruction is final', () => {
    render(<LncurlCountdown balanceSats={6} />)

    expect(
      screen.getByText(/Costs 1 sat every 4 hours.*can't be recovered/)
    ).toBeInTheDocument()
  })
})
