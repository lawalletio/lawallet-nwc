import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LightningAddressHero } from '@/components/admin/lightning-address-hero'

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true
  })
})
afterEach(() => vi.useRealTimers())

const link = () => screen.queryByRole('link', { name: /configure/i })
const pill = () =>
  screen.getByRole('button', { name: 'Copy your Lightning Address' })

it('shows the link to configure the address for four seconds after a click', async () => {
  const { unmount } = render(
    <LightningAddressHero address="ana@lawallet.io" configureHref="/admin" />
  )
  expect(link()).toBeNull()

  await act(async () => fireEvent.click(pill()))
  expect(link()).toBeInTheDocument()

  // A second click starts the four seconds again.
  act(() => vi.advanceTimersByTime(3000))
  await act(async () => fireEvent.click(pill()))
  act(() => vi.advanceTimersByTime(3999))
  expect(link()).toBeInTheDocument()
  act(() => vi.advanceTimersByTime(1))
  expect(link()).toBeNull()

  await act(async () => fireEvent.click(pill()))
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})
