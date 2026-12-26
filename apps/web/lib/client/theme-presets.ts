// Plain module (no 'use client') so the server root layout can inline
// `themeBootScript()` while ThemeProvider keeps applying the same values.

// ─── Brand colour presets ──────────────────────────────────────────────────
// The LaWallet brand lights every page with one tone; Lightning blue is the
// default. A community's brand colour replaces that default tone — network
// tones (`data-tone="ln | btc | usdt | bank"`) stay the kit's own. A preset
// is one hex: its light step, its `r g b` triplet for alpha mixes and the
// label colour that sits on it are derived, the way the kit builds a tone.

export interface ThemePreset {
  name: string
  /** Stored in `Settings.brand_theme`; never change a shipped value. */
  hex: string
  /** Backdrop pool colour as `r g b`. Defaults to the light step. */
  pool?: string
}

export const THEME_PRESETS: ThemePreset[] = [
  { name: 'Lightning', hex: '#4c8dff', pool: '56 189 248' },
  { name: 'Neutral', hex: '#f5f5f5' },
  { name: 'Pink', hex: '#ec4899' },
  { name: 'Orange', hex: '#f97316' },
  { name: 'Yellow', hex: '#eab308' },
  { name: 'Green', hex: '#22c55e' },
  { name: 'Blue', hex: '#3b82f6' },
  { name: 'Violet', hex: '#8b5cf6' },
  { name: 'Purple', hex: '#a855f7' }
]

type Rgb = [number, number, number]

const NIGHT = '#0a0a0a'
const WHITE = '#ffffff'

function toRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16)
  return [n >> 16, (n >> 8) & 255, n & 255]
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map(c => c.toString(16).padStart(2, '0')).join('')}`
}

function mix(hex: string, into: 0 | 255, amount: number): Rgb {
  return toRgb(hex).map(c => Math.round(c + (into - c) * amount)) as Rgb
}

/** `hex` moved `amount` (0–1) of the way to white (255) or black (0). */
export function mixHex(hex: string, into: 0 | 255, amount: number): string {
  return toHex(mix(hex, into, amount))
}

/** WCAG 2 contrast ratio of a white label on `hex`. */
function whiteContrast(hex: string): number {
  const [r, g, b] = toRgb(hex).map(c => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05)
}

/**
 * Label colour on a fill of `hex`. The kit keeps white on its own tones,
 * down to Bitcoin orange (2.3 : 1); only lighter community colours (Yellow,
 * Neutral) flip to Night.
 */
export function onTone(hex: string): string {
  return whiteContrast(hex) < 2.2 ? NIGHT : WHITE
}

// ─── Rounding presets ─────────────────────────────────────────────────────
// `scale` multiplies every brand radius; `pill` is the radius of pill-shaped
// controls (buttons, chips, badges). Full is the brand's own shape.

export const ROUNDING_OPTIONS = ['None', 'Small', 'Medium', 'Full'] as const
export type RoundingOption = (typeof ROUNDING_OPTIONS)[number]

export const ROUNDING_VALUES: Record<
  RoundingOption,
  { scale: string; pill: string }
> = {
  None: { scale: '0', pill: '0px' },
  Small: { scale: '0.4', pill: '8px' },
  Medium: { scale: '0.7', pill: '14px' },
  Full: { scale: '1', pill: '999px' }
}

export const COLOR_STORAGE_KEY = 'lawallet-theme-color'
export const ROUNDING_STORAGE_KEY = 'lawallet-theme-rounding'
export const DEFAULT_PRESET = THEME_PRESETS[0] // Lightning, the brand's default tone
export const DEFAULT_ROUNDING: RoundingOption = 'Full'

/** The CSS custom properties a preset sets on `<html>` (see globals.css). */
export function presetVars(preset: ThemePreset): Record<string, string> {
  const light = mix(preset.hex, 255, 0.3)
  return {
    '--lw-brand': preset.hex,
    '--lw-brand-rgb': toRgb(preset.hex).join(' '),
    '--lw-brand-light': toHex(light),
    '--lw-brand-pool-rgb': preset.pool ?? light.join(' '),
    '--lw-brand-on': onTone(preset.hex)
  }
}

/** The CSS custom properties a rounding option sets on `<html>`. */
export function roundingVars(option: RoundingOption): Record<string, string> {
  const { scale, pill } = ROUNDING_VALUES[option]
  return { '--lw-round': scale, '--lw-round-pill': pill }
}

/**
 * Inline `<head>` script: applies the stored brand colour and rounding
 * before first paint, so the page doesn't flash the CSS defaults until
 * ThemeProvider's effect runs. Falls back to the default preset (what the
 * provider applies anyway) and never throws.
 */
export function themeBootScript(): string {
  const presets = Object.fromEntries(
    THEME_PRESETS.map(p => [p.hex, presetVars(p)])
  )
  const roundings = Object.fromEntries(
    ROUNDING_OPTIONS.map(o => [o, roundingVars(o)])
  )
  return `(function(){try{var P=${inlineJson(presets)},R=${inlineJson(
    roundings
  )},s=document.documentElement.style,c=localStorage.getItem(${inlineJson(
    COLOR_STORAGE_KEY
  )}),r=localStorage.getItem(${inlineJson(
    ROUNDING_STORAGE_KEY
  )}),p=(c&&P[c])||P[${inlineJson(
    DEFAULT_PRESET.hex
  )}],k;for(k in p)s.setProperty(k,p[k]);if(r&&R[r])for(k in R[r])s.setProperty(k,R[r][k])}catch(e){}})()`
}

/** JSON safe inside an inline `<script>`: nothing in it can close the tag or end a line. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>/\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}
