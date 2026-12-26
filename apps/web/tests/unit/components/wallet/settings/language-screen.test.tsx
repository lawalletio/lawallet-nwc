import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const back = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back }),
  usePathname: () => '/wallet/settings/language'
}))

import { LanguageScreen } from '@/components/wallet/settings/language-screen'
import { setLocalePreference } from '@/lib/client/i18n'

const STORAGE_KEY = 'lawallet-locale:v1'
const option = (name: RegExp | string) => screen.getByRole('radio', { name })

beforeEach(() => {
  back.mockReset()
  setLocalePreference(null)
})

describe('LanguageScreen', () => {
  it('follows the device language until the user picks one', () => {
    render(<LanguageScreen />)

    expect(
      screen.getByRole('radiogroup', { name: 'Language' })
    ).toBeInTheDocument()
    expect(option(/^Automatic/)).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('Device language · English')).toBeInTheDocument()
    expect(option('English')).toHaveAttribute('aria-checked', 'false')
    expect(option('Español')).toHaveAttribute('aria-checked', 'false')
  })

  it('remembers an explicit language across reloads', async () => {
    render(<LanguageScreen />)

    await userEvent.click(option('Español'))

    expect(option('Español')).toHaveAttribute('aria-checked', 'true')
    expect(option(/^Automatic/)).toHaveAttribute('aria-checked', 'false')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('es')
  })

  it('shows a stored choice as the selected one', () => {
    setLocalePreference('en')
    render(<LanguageScreen />)

    expect(option('English')).toHaveAttribute('aria-checked', 'true')
    expect(option(/^Automatic/)).toHaveAttribute('aria-checked', 'false')
  })

  it('forgets the stored choice when switching back to Automatic', async () => {
    setLocalePreference('es')
    render(<LanguageScreen />)

    await userEvent.click(option(/^Automatic/))

    expect(option(/^Automatic/)).toHaveAttribute('aria-checked', 'true')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('goes back to the previous screen', async () => {
    render(<LanguageScreen />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(back).toHaveBeenCalledTimes(1)
  })
})
