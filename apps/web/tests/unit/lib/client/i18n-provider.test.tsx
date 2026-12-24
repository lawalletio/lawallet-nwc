import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  I18nProvider,
  setLocalePreference,
  useLocale,
  useLocalePreference,
  useT
} from '@/lib/client/i18n'
import { intlLocale } from '@/lib/client/i18n/active-locale'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-locale:v1'

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider>{children}</I18nProvider>
)

function Title() {
  return <h1 lang={useLocale()}>{useT().settings.title}</h1>
}

function deviceLanguages(languages: string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages)
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('I18nProvider', () => {
  it('follows the device language when the user has not chosen one', async () => {
    deviceLanguages(['es-AR', 'en-US'])

    render(<Title />, { wrapper })

    const heading = await screen.findByText('Ajustes')
    expect(heading).toHaveAttribute('lang', 'es')
    expect(document.documentElement.lang).toBe('es')
  })

  it('stays in English for a device language it has no dictionary for', () => {
    deviceLanguages(['fr-FR', 'de'])

    render(<Title />, { wrapper })

    expect(screen.getByRole('heading')).toHaveTextContent('Settings')
    expect(document.documentElement.lang).toBe('en')
  })

  it('prefers the explicit choice over the device language', () => {
    deviceLanguages(['es-AR'])
    window.localStorage.setItem(KEY, 'en')

    render(<Title />, { wrapper })

    expect(screen.getByRole('heading')).toHaveTextContent('Settings')
  })

  it.each(['fr', 'ES', '', '{"locale":"es"}'])(
    'ignores the corrupted stored choice %j and follows the device',
    stored => {
      deviceLanguages(['en-US'])
      window.localStorage.setItem(KEY, stored)

      const { result } = renderHook(() => useLocale(), { wrapper })

      expect(result.current).toBe('en')
    }
  )

  // BUG: `isLocale` checks `value in LOCALES`, which is also true for keys
  // inherited from Object.prototype. A stored "toString" / "constructor" is
  // accepted as the locale, `dicts[locale]` resolves to a prototype function
  // and every `t.<namespace>.<key>` read throws: the wallet cannot render.
  // Correct: only own keys of LOCALES are locales.
  it.fails.each(['toString', 'constructor'])(
    'ignores the stored choice %j, which is not a locale',
    stored => {
      deviceLanguages(['en-US'])
      window.localStorage.setItem(KEY, stored)

      const { result } = renderHook(() => useLocale(), { wrapper })

      expect(result.current).toBe('en')
    }
  )

  it('switches when the device language changes while the wallet is open', async () => {
    deviceLanguages(['en-US'])
    render(<Title />, { wrapper })
    expect(screen.getByRole('heading')).toHaveTextContent('Settings')

    deviceLanguages(['es-ES'])
    act(() => {
      window.dispatchEvent(new Event('languagechange'))
    })

    expect(await screen.findByText('Ajustes')).toBeInTheDocument()
  })

  it('follows a language chosen in another tab and ignores unrelated keys', async () => {
    deviceLanguages(['en-US'])
    render(<Title />, { wrapper })

    window.localStorage.setItem(KEY, 'es')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }))
    })
    expect(screen.getByRole('heading')).toHaveTextContent('Settings')

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })
    expect(await screen.findByText('Ajustes')).toBeInTheDocument()
  })

  it('formats dates in the wallet language while mounted and in English after it unmounts', async () => {
    deviceLanguages(['es-AR'])
    const view = render(<Title />, { wrapper })
    await screen.findByText('Ajustes')

    expect(intlLocale()).toBe('es-AR')

    view.unmount()
    expect(intlLocale()).toBeUndefined()
  })
})

describe('language preference', () => {
  it('is empty until the user picks a language, and empty again when they go back to the device language', () => {
    const { result } = renderHook(() => useLocalePreference())
    expect(result.current).toBeNull()

    act(() => setLocalePreference('es'))
    expect(result.current).toBe('es')
    expect(window.localStorage.getItem(KEY)).toBe('es')

    act(() => setLocalePreference(null))
    expect(result.current).toBeNull()
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it('does not break the picker when the choice cannot be saved', () => {
    blockStorage('localStorage', ['setItem', 'removeItem'])
    const { result } = renderHook(() => useLocalePreference())

    expect(() => {
      act(() => setLocalePreference('es'))
      act(() => setLocalePreference(null))
    }).not.toThrow()
    expect(result.current).toBeNull()
  })

  it('reads as "follow the device" when storage cannot be read', () => {
    window.localStorage.setItem(KEY, 'es')
    blockStorage('localStorage', ['getItem'])
    deviceLanguages(['en-US'])

    expect(renderHook(() => useLocalePreference()).result.current).toBeNull()
    expect(renderHook(() => useLocale(), { wrapper }).result.current).toBe('en')
  })
})
