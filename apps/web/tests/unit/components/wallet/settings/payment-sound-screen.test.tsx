import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// Selecting and previewing a sound is covered next door, in
// `tests/unit/components/wallet/payment-sound-screen.test.tsx`.

const mocks = vi.hoisted(() => ({ back: vi.fn(), play: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: mocks.back }),
  usePathname: () => '/wallet/settings/payment-sound'
}))

vi.mock('@/lib/client/payment-sound', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/payment-sound')>()),
  playPaymentSuccessSound: mocks.play
}))

import { PaymentSoundScreen } from '@/components/wallet/settings/payment-sound-screen'

const STORAGE_KEY = 'lawallet-payment-sound:v1'
const option = (name: RegExp) => screen.getByRole('radio', { name })

beforeEach(() => {
  window.localStorage.clear()
  mocks.back.mockReset()
  mocks.play.mockReset()
})

describe('PaymentSoundScreen', () => {
  it('is silent until the user picks a sound', () => {
    render(<PaymentSoundScreen />)

    expect(
      screen.getByRole('radiogroup', { name: 'Successful payment sound' })
    ).toBeInTheDocument()
    expect(option(/Off/)).toHaveAttribute('aria-checked', 'true')
    expect(option(/Chime/)).toHaveAttribute('aria-checked', 'false')
    expect(mocks.play).not.toHaveBeenCalled()
  })

  it('turns the sound back off and stores that choice', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'chime')
    render(<PaymentSoundScreen />)
    expect(option(/Chime/)).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(option(/Off/))

    expect(option(/Off/)).toHaveAttribute('aria-checked', 'true')
    expect(option(/Chime/)).toHaveAttribute('aria-checked', 'false')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('off')
  })

  it('goes back to the previous screen', async () => {
    render(<PaymentSoundScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.back).toHaveBeenCalledTimes(1)
  })
})
