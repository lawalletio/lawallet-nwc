import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import {
  formatDateTime,
  formatMsats,
  formatRelativeTime,
  humanizeStatus,
  truncateHex,
  truncateNpub
} from '@/lib/client/format'
import { setActiveLocale } from '@/lib/client/i18n/active-locale'

const NOW = new Date('2026-03-15T12:00:00Z')
const ago = (ms: number) => new Date(NOW.getTime() - ms)
const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setActiveLocale('en')
})

describe('formatMsats', () => {
  it('formats amounts beyond the safe integer range without losing a digit', () => {
    expect(formatMsats('123456789012345678901234')).toBe(
      '123,456,789,012,345,678,901.234 sats'
    )
  })

  it('ignores leading zeros', () => {
    expect(formatMsats('0001000')).toBe('1 sats')
    expect(formatMsats('000')).toBe('0 sats')
  })

  it('keeps a large negative amount negative and grouped', () => {
    expect(formatMsats('-1234567890')).toBe('−1,234,567.89 sats')
  })

  it.each(['', '-', 'abc', '1.5', '1e3', ' 1000', '+5'])(
    'shows the raw value %j as msats rather than inventing an amount',
    value => {
      expect(formatMsats(value)).toBe(`${value} msats`)
    }
  )
})

describe('formatRelativeTime', () => {
  it.each([
    [0, 'just now'],
    [59 * SEC, 'just now'],
    [MIN, '1m ago'],
    [59 * MIN, '59m ago'],
    [HOUR, '1h ago'],
    [23 * HOUR, '23h ago'],
    [DAY, '1d ago'],
    [29 * DAY, '29d ago'],
    [30 * DAY, '1mo ago'],
    [359 * DAY, '11mo ago'],
    [365 * DAY, '1y ago'],
    [800 * DAY, '2y ago']
  ])('describes %d ms ago as %s', (ms, text) => {
    expect(formatRelativeTime(ago(ms))).toBe(text)
  })

  it('accepts an ISO string', () => {
    expect(formatRelativeTime(ago(2 * HOUR).toISOString())).toBe('2h ago')
  })

  it.each([null, undefined, '', 'not a date', new Date(Number.NaN)])(
    'shows a dash for %j instead of "Invalid Date"',
    value => {
      expect(formatRelativeTime(value)).toBe('—')
    }
  )

  it('does not show a negative age for a timestamp slightly in the future (clock skew)', () => {
    expect(formatRelativeTime(ago(-5 * SEC))).toBe('just now')
  })

  it.each([
    [30 * SEC, 0, 'second'],
    [5 * MIN, -5, 'minute'],
    [3 * HOUR, -3, 'hour'],
    [4 * DAY, -4, 'day'],
    [65 * DAY, -2, 'month'],
    [800 * DAY, -2, 'year']
  ] as const)(
    'uses the same buckets in Spanish for %d ms ago',
    (ms, value, unit) => {
      setActiveLocale('es')
      const expected = new Intl.RelativeTimeFormat('es', {
        numeric: 'auto',
        style: 'narrow'
      }).format(value, unit)

      expect(formatRelativeTime(ago(ms))).toBe(expected)
    }
  )
})

describe('formatDateTime', () => {
  it('returns the fallback for a missing or unparseable value', () => {
    expect(formatDateTime(null)).toBe('Unknown time')
    expect(formatDateTime(undefined, '—')).toBe('—')
    expect(formatDateTime('not a date')).toBe('Unknown time')
    expect(formatDateTime(Number.NaN)).toBe('Unknown time')
    expect(formatDateTime(new Date(Number.NaN), 'n/a')).toBe('n/a')
  })

  it('renders the same instant identically from a Date, epoch millis or an ISO string', () => {
    const text = formatDateTime(NOW)

    expect(text).toMatch(/2026/)
    expect(formatDateTime(NOW.getTime())).toBe(text)
    expect(formatDateTime(NOW.toISOString())).toBe(text)
    // Epoch 0 is a real date, not "missing".
    expect(formatDateTime(0)).toMatch(/19(69|70)/)
  })

  it('follows the wallet language, using the device regional variant when it matches', () => {
    vi.stubGlobal('navigator', { languages: ['en-US', 'es-AR'] })
    setActiveLocale('es')

    expect(formatDateTime(NOW)).toBe(
      NOW.toLocaleString('es-AR', { dateStyle: 'medium', timeStyle: 'short' })
    )
  })

  it('uses the bare wallet language when the device has no variant of it', () => {
    vi.stubGlobal('navigator', { languages: ['en-US'] })
    setActiveLocale('es')

    expect(formatDateTime(NOW)).toBe(
      NOW.toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' })
    )
  })
})

describe('truncateNpub', () => {
  const pubkey = 'a'.repeat(64)
  const npub = nip19.npubEncode(pubkey)

  it('shows the start and end of the npub, never the raw hex', () => {
    expect(truncateNpub(pubkey)).toBe(
      `${npub.slice(0, 13)}...${npub.slice(-8)}`
    )
    expect(truncateNpub(pubkey, 4)).toBe(
      `${npub.slice(0, 9)}...${npub.slice(-4)}`
    )
  })

  it('returns the whole npub when it already fits', () => {
    expect(truncateNpub(pubkey, 40)).toBe(npub)
  })

  it('falls back to a shortened raw value for a pubkey that cannot be encoded', () => {
    expect(truncateNpub('not-a-valid-pubkey')).toBe('not-a-va...bkey')
  })
})

describe('humanizeStatus', () => {
  it.each([
    ['PARTIALLY_SENT', 'Partially sent'],
    ['PAID', 'Paid'],
    ['already lower', 'Already lower'],
    ['', '']
  ])('turns %j into %j', (status, text) => {
    expect(humanizeStatus(status)).toBe(text)
  })
})

describe('truncateHex', () => {
  it('keeps both ends of a long id', () => {
    expect(truncateHex('0123456789abcdef0123456789abcdef')).toBe(
      '01234567...89abcdef'
    )
    expect(truncateHex('0123456789abcdef', 2)).toBe('01...ef')
  })

  it('leaves an id alone when truncating would not make it shorter', () => {
    expect(truncateHex('04:ab:cd:ef')).toBe('04:ab:cd:ef')
    expect(truncateHex('0123456789abcdef012')).toBe('0123456789abcdef012')
  })
})
