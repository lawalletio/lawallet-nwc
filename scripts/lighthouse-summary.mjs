#!/usr/bin/env node
// Markdown score table from an LHCI run: reads .lighthouseci/manifest.json
// (+ links.json when uploaded) and prints one row per URL's representative run.
// Usage: node scripts/lighthouse-summary.mjs [dir=.lighthouseci] [title]
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2] || '.lighthouseci'
const title = process.argv[3] || 'Lighthouse'
const read = f => JSON.parse(readFileSync(join(dir, f), 'utf8'))

const manifest = read('manifest.json')
const links = existsSync(join(dir, 'links.json')) ? read('links.json') : {}

const score = s => (s == null ? '–' : Math.round(s * 100))
const ms = v => (v == null ? '–' : `${(v / 1000).toFixed(2)}s`)
const kb = v => (v == null ? '–' : `${Math.round(v / 1024)} KB`)

const rows = manifest
  .filter(r => r.isRepresentativeRun)
  .map(r => {
    const lhr = JSON.parse(readFileSync(r.jsonPath, 'utf8'))
    const a = lhr.audits
    const js = a['resource-summary']?.details?.items?.find(
      i => i.resourceType === 'script'
    )
    const path = new URL(r.url).pathname
    const page = links[r.url] ? `[${path}](${links[r.url]})` : path
    const s = r.summary
    return `| ${page} | ${score(s.performance)} | ${score(s.accessibility)} | ${score(s['best-practices'])} | ${score(s.seo)} | ${ms(a['largest-contentful-paint']?.numericValue)} | ${(a['cumulative-layout-shift']?.numericValue ?? 0).toFixed(3)} | ${Math.round(a['total-blocking-time']?.numericValue ?? 0)}ms | ${kb(js?.transferSize)} |`
  })

console.log(`#### ${title}

| Page | Perf | A11y | BP | SEO | LCP | CLS | TBT | JS (gz) |
| --- | --: | --: | --: | --: | --: | --: | --: | --: |
${rows.join('\n')}`)
