#!/usr/bin/env node

// Vendors the LaWallet brand kit (github.com/lawalletio/branding) into
// apps/web: design tokens, DESIGN.md, logo files, app icons and symbols.
//
//   pnpm brand:sync            # main
//   pnpm brand:sync <ref>      # a tag, branch or commit
//   pnpm brand:sync <dir>      # a local checkout of the kit
//
// Everything it writes is generated — change the kit, not the copies.
// Every source is checked before anything is written, so a kit that drops or
// renames a file leaves the vendored tree untouched instead of half-synced.

import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const web = join(root, 'apps', 'web')
const source = process.argv[2] || 'main'

// [kit path, destination under apps/web]. A trailing slash mirrors a kit
// directory: the destination is emptied first, so a dropped symbol goes too.
const FILES = [
  ['tokens/tokens.css', 'app/brand/tokens.css'],
  ['DESIGN.md', 'DESIGN.md'],
  // The two paths every brand-bearing surface falls back to (use-brand.ts).
  ['logo/svg/lawallet-logo-on-dark.svg', 'public/logos/lawallet.svg'],
  ['logo/svg/lawallet-isotype-color.svg', 'public/logos/lawallet-isotypo.svg'],
  // Raster logos: emails cannot show SVG (lib/email/send.ts), and the README
  // shows the on-light logo to readers in a light colour scheme.
  [
    'logo/png/lawallet-logo-on-dark-600w.png',
    'public/logos/lawallet-white.png'
  ],
  ['logo/png/lawallet-logo-on-light-1200w.png', 'public/logos/lawallet.png'],
  // Next file conventions: favicon, SVG icon, apple-touch icon.
  ['logo/favicon.ico', 'app/favicon.ico'],
  ['logo/favicon.svg', 'app/icon.svg'],
  ['logo/png/lawallet-app-icon-180.png', 'app/apple-icon.png'],
  // PWA manifest icons. The tile keeps the isotype inside the maskable safe
  // zone, so the same file serves both purposes.
  ['logo/png/lawallet-app-icon-192.png', 'public/icons/icon-192.png'],
  ['logo/png/lawallet-app-icon-512.png', 'public/icons/icon-512.png'],
  ['logo/png/lawallet-app-icon-512.png', 'public/icons/icon-maskable-512.png'],
  ['symbols/svg/', 'public/brand/symbols/']
]

// The service worker serves logos and icons cache-first at fixed URLs, so a
// sync that changes any of them must retire that cache.
const SW = join(web, 'public', 'sw.js')

// The commit a local checkout is at, so SOURCE.json still names what shipped.
function localRef(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8'
    }).trim()
  } catch {
    return 'local checkout'
  }
}

async function fetchKit(ref, dir) {
  const res = await fetch(
    `https://codeload.github.com/lawalletio/branding/tar.gz/${ref}`
  )
  if (!res.ok) throw new Error(`Could not download the kit at "${ref}"`)
  const tarball = join(dir, 'kit.tar.gz')
  writeFileSync(tarball, Buffer.from(await res.arrayBuffer()))
  execFileSync('tar', ['-xzf', tarball, '-C', dir, '--strip-components=1'])
}

const list = dir => (existsSync(dir) ? readdirSync(dir) : [])
const same = (a, b) => existsSync(b) && readFileSync(a).equals(readFileSync(b))

function sync(kit) {
  // Phase 1: resolve every source. Write nothing if one is missing.
  const missing = []
  const copies = []
  const mirrors = []
  for (const [from, to] of [...FILES, ['package.json', null]]) {
    if (!existsSync(join(kit, from))) {
      if (!missing.includes(from)) missing.push(from)
    } else if (to && from.endsWith('/')) {
      mirrors.push(join(web, to))
      for (const name of readdirSync(join(kit, from))) {
        copies.push([join(kit, from, name), join(web, to, name)])
      }
    } else if (to) {
      copies.push([join(kit, from), join(web, to)])
    }
  }
  if (missing.length) {
    console.error(
      `Nothing written. Missing from the kit:\n${missing.map(p => `  ${p}`).join('\n')}`
    )
    process.exitCode = 1
    return
  }

  // Phase 2: write.
  const targets = new Set(copies.map(([, to]) => to))
  const changed =
    copies.some(([from, to]) => !same(from, to)) ||
    mirrors.some(dir => list(dir).some(name => !targets.has(join(dir, name))))
  for (const dir of mirrors) rmSync(dir, { recursive: true, force: true })
  for (const [from, to] of copies) {
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
  }

  const { version } = JSON.parse(readFileSync(join(kit, 'package.json')))
  writeFileSync(
    join(web, 'app/brand/SOURCE.json'),
    `${JSON.stringify({ kit: '@lawallet/branding', version, source: local ? localRef(kit) : source }, null, 2)}\n`
  )
  console.log(
    `Synced ${copies.length} files from @lawallet/branding ${version}`
  )
  if (changed) bumpCacheVersion()
}

function bumpCacheVersion() {
  const sw = readFileSync(SW, 'utf8')
  const next = sw.replace(
    /const CACHE_VERSION = 'v(\d+)'/,
    (_, n) => `const CACHE_VERSION = 'v${Number(n) + 1}'`
  )
  if (next === sw) {
    console.warn(`The kit changed: bump CACHE_VERSION in ${SW} by hand.`)
    return
  }
  writeFileSync(SW, next)
  console.log('The kit changed: bumped CACHE_VERSION in apps/web/public/sw.js.')
}

const local = existsSync(source) && statSync(source).isDirectory()
const kit = local ? source : mkdtempSync(join(tmpdir(), 'lawallet-branding-'))

try {
  if (!local) await fetchKit(source, kit)
  sync(kit)
} finally {
  if (!local) rmSync(kit, { recursive: true, force: true })
}
