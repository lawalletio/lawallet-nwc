import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const svg = readFileSync(
  join(process.cwd(), 'public/logos/lawallet.svg'),
  'utf8'
)

describe('vendored LaWallet logotype', () => {
  it('has a viewBox that holds the whole wordmark', () => {
    const [x, y, width, height] = svg
      .match(/viewBox="([^"]+)"/)![1]
      .split(' ')
      .map(Number)
    // The wordmark is the first path; it only uses absolute M, L, C and Z, so
    // its numbers are plain x,y pairs.
    const d = svg.match(/<path[^>]* d="([^"]+)"/)![1]
    expect(d).toMatch(/^[MLCZ\d\s.-]+$/)
    const n = d.match(/-?[\d.]+/g)!.map(Number)
    const xs = n.filter((_, i) => i % 2 === 0)
    const ys = n.filter((_, i) => i % 2 === 1)

    expect(Math.min(...xs)).toBeGreaterThanOrEqual(x)
    expect(Math.max(...xs)).toBeLessThanOrEqual(x + width)
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(y)
    // The round letters overshoot the baseline: this is the edge that was cut.
    expect(Math.max(...ys)).toBeLessThanOrEqual(y + height)
  })
})
