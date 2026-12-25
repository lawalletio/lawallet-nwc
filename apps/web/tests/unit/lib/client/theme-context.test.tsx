import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'

const { settings } = vi.hoisted(() => ({
  settings: { data: undefined as Record<string, unknown> | undefined }
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => settings
}))

import { ThemeProvider, useTheme } from '@/lib/client/theme-context'
import {
  COLOR_STORAGE_KEY,
  DEFAULT_PRESET,
  DEFAULT_ROUNDING,
  ROUNDING_STORAGE_KEY,
  THEME_PRESETS,
  presetVars,
  roundingVars
} from '@/lib/client/theme-presets'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const PINK = THEME_PRESETS.find(p => p.name === 'Pink')!
const GREEN = THEME_PRESETS.find(p => p.name === 'Green')!

const wrapper = ({ children }: { children: ReactNode }) => (
  <ThemeProvider>{children}</ThemeProvider>
)

const cssVar = (name: string) =>
  document.documentElement.style.getPropertyValue(name)

function expectApplied(vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) {
    expect(cssVar(name), name).toBe(value)
  }
}

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('style')
  settings.data = undefined
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useTheme', () => {
  it('fails loudly outside a ThemeProvider', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => renderHook(() => useTheme())).toThrow(
      'useTheme must be used within ThemeProvider'
    )
    silence.mockRestore()
  })
})

describe('ThemeProvider', () => {
  it('starts on the brand default and paints it on <html>', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(DEFAULT_PRESET)
    expect(result.current.rounding).toBe(DEFAULT_ROUNDING)
    expect(result.current.presets).toBe(THEME_PRESETS)
    expectApplied(presetVars(DEFAULT_PRESET))
    expectApplied(roundingVars(DEFAULT_ROUNDING))
  })

  it('restores the colour and rounding saved on this device', () => {
    window.localStorage.setItem(COLOR_STORAGE_KEY, PINK.hex)
    window.localStorage.setItem(ROUNDING_STORAGE_KEY, 'Small')

    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(PINK)
    expect(result.current.rounding).toBe('Small')
    expectApplied(presetVars(PINK))
    expectApplied(roundingVars('Small'))
  })

  it('ignores a saved colour or rounding it does not know', () => {
    window.localStorage.setItem(COLOR_STORAGE_KEY, 'url(javascript:alert(1))')
    window.localStorage.setItem(ROUNDING_STORAGE_KEY, 'Huge')

    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(DEFAULT_PRESET)
    expect(result.current.rounding).toBe(DEFAULT_ROUNDING)
    expectApplied(presetVars(DEFAULT_PRESET))
  })

  it('applies and saves a colour picked by the user', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })

    act(() => result.current.setTheme(GREEN))

    expect(result.current.activePreset).toBe(GREEN)
    expectApplied(presetVars(GREEN))
    expect(window.localStorage.getItem(COLOR_STORAGE_KEY)).toBe(GREEN.hex)
  })

  it('applies and saves a rounding picked by the user', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })

    act(() => result.current.setRounding('None'))

    expect(result.current.rounding).toBe('None')
    expectApplied(roundingVars('None'))
    expect(window.localStorage.getItem(ROUNDING_STORAGE_KEY)).toBe('None')
  })

  it('lets the community settings override what was saved on the device', () => {
    window.localStorage.setItem(COLOR_STORAGE_KEY, PINK.hex)
    settings.data = { brand_theme: GREEN.hex, brand_rounding: 'Medium' }

    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(GREEN)
    expect(result.current.rounding).toBe('Medium')
    expectApplied(presetVars(GREEN))
    expectApplied(roundingVars('Medium'))
    expect(window.localStorage.getItem(COLOR_STORAGE_KEY)).toBe(GREEN.hex)
    expect(window.localStorage.getItem(ROUNDING_STORAGE_KEY)).toBe('Medium')
  })

  it('follows the community settings when they arrive after the first paint', () => {
    const view = render(
      <ThemeProvider>
        <span>wallet</span>
      </ThemeProvider>
    )
    expectApplied(presetVars(DEFAULT_PRESET))

    settings.data = { brand_theme: PINK.hex }
    view.rerender(
      <ThemeProvider>
        <span>wallet</span>
      </ThemeProvider>
    )

    expectApplied(presetVars(PINK))
    expect(screen.getByText('wallet')).toBeInTheDocument()
  })

  it.each([
    ['an unknown colour', { brand_theme: '#000000' }],
    ['a colour that is not text', { brand_theme: 7 }],
    ['an unknown rounding', { brand_rounding: 'Huge' }],
    ['a rounding that is not text', { brand_rounding: null }]
  ])('keeps the current look when the settings carry %s', (_label, data) => {
    window.localStorage.setItem(COLOR_STORAGE_KEY, PINK.hex)
    window.localStorage.setItem(ROUNDING_STORAGE_KEY, 'Small')
    settings.data = data

    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(PINK)
    expect(result.current.rounding).toBe('Small')
    expect(window.localStorage.getItem(COLOR_STORAGE_KEY)).toBe(PINK.hex)
  })

  it('uses the defaults when saved preferences cannot be read', () => {
    window.localStorage.setItem(COLOR_STORAGE_KEY, PINK.hex)
    blockStorage('localStorage', ['getItem'])

    const { result } = renderHook(() => useTheme(), { wrapper })

    expect(result.current.activePreset).toBe(DEFAULT_PRESET)
    expect(result.current.rounding).toBe(DEFAULT_ROUNDING)
  })

  it('still changes the look for this visit when the choice cannot be saved', () => {
    settings.data = { brand_theme: PINK.hex, brand_rounding: 'Small' }
    blockStorage('localStorage', ['setItem'])

    const { result } = renderHook(() => useTheme(), { wrapper })
    expectApplied(presetVars(PINK))
    expectApplied(roundingVars('Small'))

    settings.data = undefined
    act(() => {
      result.current.setTheme(GREEN)
      result.current.setRounding('None')
    })

    expectApplied(presetVars(GREEN))
    expectApplied(roundingVars('None'))
  })
})
