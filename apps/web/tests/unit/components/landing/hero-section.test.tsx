import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HeroSection } from '@/components/landing/hero-section'

const onClaim = vi.fn()
const onSetup = vi.fn()

function renderHero(
  props: Partial<React.ComponentProps<typeof HeroSection>> = {}
) {
  return render(
    <HeroSection
      onClaim={onClaim}
      onSetup={onSetup}
      setupNeeded={false}
      domain="example.com"
      loading={false}
      {...props}
    />
  )
}

/** The sample address in the hero pill, as one string. */
const sampleAddress = () => screen.getByText(/^@.+\.com$/).textContent

function reducedMotion(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches
  } as MediaQueryList)
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  onClaim.mockReset()
  onSetup.mockReset()
})

describe('HeroSection', () => {
  it('invites a visitor to claim an address at the community domain', async () => {
    renderHero()

    expect(
      screen.getByRole('heading', { name: /Get your\s*Lightning address\./ })
    ).toBeInTheDocument()
    expect(screen.getByText(/Claim a name at example\.com/)).toBeInTheDocument()
    expect(sampleAddress()).toBe('user@example.com')

    await userEvent.click(
      screen.getByRole('button', { name: 'Claim your address' })
    )
    expect(onClaim).toHaveBeenCalledTimes(1)
    expect(onSetup).not.toHaveBeenCalled()
  })

  it('sends the visitor to setup, not to a claim, while the instance has no root', async () => {
    renderHero({ setupNeeded: true })

    expect(
      screen.getByRole('heading', { name: /Your community\.\s*Your server\./ })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/This instance is not set up yet/)
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Claim your address' })
    ).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Set up' }))
    expect(onSetup).toHaveBeenCalledTimes(1)
    expect(onClaim).not.toHaveBeenCalled()
  })

  it('does not act on the call to action while the settings are still loading', async () => {
    renderHero({ loading: true })

    const cta = screen.getByRole('button', { name: 'Claim your address' })
    expect(cta).toBeDisabled()
    await userEvent.click(cta)
    expect(onClaim).not.toHaveBeenCalled()
  })

  it('shows a placeholder domain until the instance has one', () => {
    renderHero({ domain: '' })

    expect(sampleAddress()).toBe('user@domain.com')
    expect(screen.getByText(/Claim a name at domain\.com/)).toBeInTheDocument()
  })

  it('swaps the sample username without the scramble for reduced motion', () => {
    reducedMotion(true)
    vi.useFakeTimers()
    renderHero()

    act(() => void vi.advanceTimersByTime(3000))
    expect(sampleAddress()).toBe('agent@example.com')
    act(() => void vi.advanceTimersByTime(3000))
    expect(sampleAddress()).toBe('bot@example.com')
  })

  it('scrambles to the next sample username and settles on it', () => {
    reducedMotion(false)
    // Every noise character is an `@`, the one that also starts the domain.
    vi.spyOn(Math, 'random').mockReturnValue(0.87)
    vi.useFakeTimers()
    renderHero()

    // Mid-scramble the text is noise; once it ends it is the next name.
    act(() => void vi.advanceTimersByTime(3000 + 35))
    expect(sampleAddress()).not.toBe('user@example.com')
    act(() => void vi.advanceTimersByTime(600))
    expect(sampleAddress()).toBe('agent@example.com')
  })
})
