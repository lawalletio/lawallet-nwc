#!/usr/bin/env node

// Release version bump + changelog scaffold.
//
//   node scripts/release.mjs --bump patch|minor|major [--dry]
//   node scripts/release.mjs --dispatch --bump patch|minor|major [--dry]
//
// `--dispatch` triggers the Release workflow instead of bumping locally; it is
// what `pnpm release <patch|minor|major>` runs. Everything below describes the
// local mode, which is the one release.yml itself drives on CI.
//
// What it does (the release.yml workflow drives this in CI):
//   1. Resolves the base version: the HIGHER of the root package.json
//      version and the latest v* git tag (they have drifted before — e.g.
//      tag v0.10.1 vs package.json 0.10.0).
//   2. Bumps the lockstep packages: root, @lawallet-nwc/web, @lawallet-nwc/cli,
//      @lawallet-nwc/listener.
//      (shared/openapi are versioned independently and untouched.)
//   3. Scaffolds docs/changelogs/v<new>.md in the house format, pre-filled
//      with the merged PRs since the last tag as raw material for the
//      narrative Summary/Highlights sections.
//
// --dry prints the plan without writing anything.

import { execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { extractChangelogEntries } from './lib/changelog.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const dispatch = args.includes('--dispatch')
const bumpIndex = args.indexOf('--bump')
const bump = bumpIndex >= 0 ? args[bumpIndex + 1] : null

// Reject unrecognised options instead of ignoring them. `--dry-run` is the
// reflex spelling of `--dry`, and dropping it silently turns an intended
// preview into a real version bump across all four lockstep packages.
const consumed =
  bumpIndex >= 0 ? new Set([bumpIndex, bumpIndex + 1]) : new Set()
const unknown = args.filter(
  (arg, i) => !consumed.has(i) && arg !== '--dry' && arg !== '--dispatch'
)

if (!['patch', 'minor', 'major'].includes(bump) || unknown.length > 0) {
  if (unknown.length > 0) {
    console.error(`Unknown option(s): ${unknown.join(' ')}`)
  }
  console.error(
    'Usage: pnpm release <patch|minor|major> [--dry]\n' +
      '       node scripts/release.mjs --bump patch|minor|major [--dry]'
  )
  process.exit(1)
}

const LOCKSTEP_PACKAGES = [
  'package.json',
  'apps/web/package.json',
  'apps/cli/package.json',
  // Ships in the same image tag as web and reports its version over /status.
  'apps/listener/package.json'
]

const git = cmd =>
  execSync(`git ${cmd}`, { cwd: root, encoding: 'utf8' }).trim()

function parseSemver(v) {
  const m = String(v)
    .replace(/^v/, '')
    .match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

// ── 1. Resolve base version (max of package.json and latest tag) ──────────

const pkgVersion = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8')
).version

const tags = git('tag -l "v*"')
  .split('\n')
  .map(t => parseSemver(t))
  .filter(Boolean)
  .sort(compareSemver)

const latestTag = tags.at(-1) ?? null
const pkgSemver = parseSemver(pkgVersion)

if (!pkgSemver) {
  console.error(`Root package.json version "${pkgVersion}" is not x.y.z`)
  process.exit(1)
}

let base = pkgSemver
if (latestTag && compareSemver(latestTag, pkgSemver) > 0) {
  console.warn(
    `! package.json (${pkgVersion}) is behind the latest tag ` +
      `(v${latestTag.join('.')}) — using the tag as the base.`
  )
  base = latestTag
}

const next = [...base]
if (bump === 'major') {
  next[0]++
  next[1] = 0
  next[2] = 0
} else if (bump === 'minor') {
  next[1]++
  next[2] = 0
} else {
  next[2]++
}
const nextVersion = next.join('.')

// ── 2. Collect merged PRs since the last tag (changelog raw material) ─────

const lastTagName = latestTag ? `v${latestTag.join('.')}` : null
let prLines = []
if (lastTagName) {
  // Walk EVERY commit since the last tag (not just --merges): this repo used
  // merge-commit PRs through v1.0.2 and squash-merge PRs since, and only the
  // former produce merge commits. extractChangelogEntries understands both.
  const log = git(`log ${lastTagName}..HEAD --pretty=format:%s%x09%b%x00`)
  const { lines, entries, prMentions } = extractChangelogEntries(log)

  // Guard: if commits in the range clearly reference PRs (#NNN) but none were
  // parsed into entries, the merge/commit style has changed out from under the
  // parser — hard-fail rather than silently scaffold an empty changelog (the
  // exact regression that emptied every v1.1.0–v1.4.0 changelog body).
  if (prMentions > 0 && entries.length === 0) {
    console.error(
      `✗ ${prMentions} commit(s) since ${lastTagName} reference a PR (#NNN) but none ` +
        `were parsed into changelog entries — the merge/commit style may have changed. ` +
        `Fix scripts/lib/changelog.mjs before releasing.`
    )
    process.exit(1)
  }

  prLines = lines
}

// ── 3. Report / apply ──────────────────────────────────────────────────────

console.log(`Release: ${bump} bump → v${nextVersion}`)
console.log(
  `Base: package.json ${pkgVersion}` +
    (lastTagName ? `, latest tag ${lastTagName}` : '')
)
console.log(`Lockstep bumps: ${LOCKSTEP_PACKAGES.join(', ')}`)
console.log(
  `Merged PRs since ${lastTagName ?? 'the beginning'}: ${prLines.length}`
)

// `--dispatch` hands the release to CI. The numbers printed above come from
// this checkout, while the workflow recomputes them from `main` — they only
// agree when this checkout is level with origin/main.
if (dispatch) {
  if (dry) {
    console.log(
      `\n--dry: would dispatch release.yml with bump=${bump}. Changelog preview:\n`
    )
    console.log(prLines.join('\n') || '(none)')
    process.exit(0)
  }
  console.log(`\nDispatching release.yml (bump=${bump}) against main…`)
  try {
    execSync(`gh workflow run release.yml -f bump=${bump}`, {
      cwd: root,
      stdio: 'inherit'
    })
  } catch {
    // gh has already printed the reason (not installed, not authenticated, or
    // a token without workflow scope). A stack trace on top adds nothing.
    console.error('\n✗ Could not dispatch release.yml — see the error above.')
    process.exit(1)
  }
  console.log('Dispatched. Watch it: gh run watch --workflow=release.yml')
  process.exit(0)
}

if (dry) {
  console.log('\n--dry: no files written. Changelog preview:\n')
  console.log(prLines.join('\n') || '(none)')
  process.exit(0)
}

for (const rel of LOCKSTEP_PACKAGES) {
  const p = path.join(root, rel)
  const pkg = JSON.parse(readFileSync(p, 'utf8'))
  pkg.version = nextVersion
  writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n')
  console.log(`bumped ${rel}`)
}

// install.sh pins the release it installs. It is fetched from main, so the
// pin has to move with the version or the hosted installer keeps installing
// the previous release.
const installerPath = path.join(root, 'install.sh')
const installerPin = /^LAWALLET_VERSION="\$\{LAWALLET_VERSION:-[^}]*\}"$/m
const installer = readFileSync(installerPath, 'utf8')
if (!installerPin.test(installer)) {
  console.error('install.sh: LAWALLET_VERSION pin not found')
  process.exit(1)
}
writeFileSync(
  installerPath,
  installer.replace(
    installerPin,
    `LAWALLET_VERSION="\${LAWALLET_VERSION:-${nextVersion}}"`
  )
)
console.log('bumped install.sh')

const changelogPath = path.join(
  root,
  'docs',
  'changelogs',
  `v${nextVersion}.md`
)
if (!existsSync(changelogPath)) {
  const today = new Date().toISOString().slice(0, 10)
  writeFileSync(
    changelogPath,
    `# v${nextVersion}

## Release date

${today}

## Summary

<!-- One-paragraph narrative of the release. -->

## Highlights

<!-- Group the PRs below into themed sections; see v0.10.0.md for the format. -->

${prLines.join('\n') || '- (no merged PRs found since the last tag)'}
`
  )
  console.log(`scaffolded docs/changelogs/v${nextVersion}.md`)
}

// Machine-readable output for the workflow. `files` is emitted so the commit
// step stages exactly what was bumped: it used to hardcode its own list, which
// silently dropped apps/listener/package.json when this list grew — the bump
// was written, never staged, and the image shipped reporting the old version.
if (process.env.GITHUB_OUTPUT) {
  writeFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${nextVersion}\nfiles=${[...LOCKSTEP_PACKAGES, 'install.sh'].join(' ')}\n`,
    { flag: 'a' }
  )
}
