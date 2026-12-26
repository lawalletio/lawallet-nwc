import { describe, it, expect, beforeEach } from 'vitest'
import {
  COLOR_STORAGE_KEY,
  DEFAULT_PRESET,
  onTone,
  presetVars,
  ROUNDING_STORAGE_KEY,
  THEME_PRESETS,
  themeBootScript
} from '@/lib/client/theme-presets'

const style = () => document.documentElement.style
const runBootScript = () => new Function(themeBootScript())()

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('style')
})

describe('themeBootScript', () => {
  it('applies the stored brand colour and rounding before React runs', () => {
    const pink = THEME_PRESETS.find(p => p.name === 'Pink')!
    localStorage.setItem(COLOR_STORAGE_KEY, pink.hex)
    localStorage.setItem(ROUNDING_STORAGE_KEY, 'Small')

    runBootScript()

    expect(style().getPropertyValue('--lw-brand')).toBe(pink.hex)
    expect(style().getPropertyValue('--lw-brand-rgb')).toBe('236 72 153')
    expect(style().getPropertyValue('--lw-round')).toBe('0.4')
    expect(style().getPropertyValue('--lw-round-pill')).toBe('8px')
  })

  it('cannot close its own inline <script> tag', () => {
    expect(themeBootScript()).not.toMatch(/[<>]/)
  })

  it('falls back to the default preset and leaves rounding to CSS when nothing is stored', () => {
    runBootScript()

    expect(style().getPropertyValue('--lw-brand')).toBe(DEFAULT_PRESET.hex)
    expect(style().getPropertyValue('--lw-round')).toBe('')
  })

  it('ignores unknown stored values', () => {
    localStorage.setItem(COLOR_STORAGE_KEY, '#000000')
    localStorage.setItem(ROUNDING_STORAGE_KEY, 'Huge')

    runBootScript()

    expect(style().getPropertyValue('--lw-brand')).toBe(DEFAULT_PRESET.hex)
    expect(style().getPropertyValue('--lw-round')).toBe('')
  })

  it('never throws when storage is unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      }
    })
    try {
      expect(runBootScript).not.toThrow()
    } finally {
      Object.defineProperty(window, 'localStorage', original)
    }
  })
})

describe('presetVars', () => {
  it("defaults to the brand's Lightning tone with its own pool colour", () => {
    expect(DEFAULT_PRESET.hex).toBe('#4c8dff')
    expect(presetVars(DEFAULT_PRESET)['--lw-brand-pool-rgb']).toBe('56 189 248')
  })

  it('keeps every colour a community may already have stored', () => {
    // Settings.brand_theme holds one of these hexes: dropping one would
    // silently reset that community to the default tone.
    for (const hex of [
      '#f5f5f5',
      '#ec4899',
      '#f97316',
      '#eab308',
      '#22c55e',
      '#3b82f6',
      '#8b5cf6',
      '#a855f7'
    ]) {
      expect(THEME_PRESETS.some(p => p.hex === hex)).toBe(true)
    }
  })

  it('puts a Night label on light fills and white on the rest', () => {
    expect(onTone('#f5f5f5')).toBe('#0a0a0a') // Neutral
    expect(onTone('#eab308')).toBe('#0a0a0a') // Yellow
    expect(onTone('#4c8dff')).toBe('#ffffff') // Lightning
    expect(onTone('#f7931a')).toBe('#ffffff') // Bitcoin: the kit keeps white
  })
})
