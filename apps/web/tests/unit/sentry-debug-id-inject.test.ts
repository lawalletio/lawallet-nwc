import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// The CLI that @sentry/nextjs runs over `.next` after a production build,
// resolved the way the build resolves it.
const fromNextjs = createRequire(
  createRequire(import.meta.url).resolve('@sentry/nextjs')
)
const fromPlugins = createRequire(
  fromNextjs.resolve('@sentry/bundler-plugins/core')
)
const cli = join(dirname(fromPlugins.resolve('sentry')), 'bin.cjs')

const DEBUG_ID = '87dcedc2-1fd4-e41f-5cf2-6dec381878ff'

// What Turbopack emits with `turbopack.debugIds` on (which @sentry/nextjs
// turns on): its own debug-ID snippet on line 1, the code from line 2, and an
// *indexed* source map whose section offset says so.
const chunk = `;!function(){try { var e=globalThis,n=(new e.Error).stack;n&&((e._debugIds|| (e._debugIds={}))[n]="${DEBUG_ID}")}catch(e){}}();
module.exports=[967327,(e,o,d)=>{}];

//# debugId=${DEBUG_ID}
//# sourceMappingURL=chunk.js.map`
const map = JSON.stringify({
  version: 3,
  sources: [],
  debugId: DEBUG_ID,
  sections: [
    {
      offset: { line: 1, column: 0 },
      map: { version: 3, sources: [], names: [], mappings: '' }
    }
  ]
})

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

describe('Sentry CLI debug-ID injection', () => {
  // The CLI used to prepend its own snippet to these chunks while leaving the
  // section offsets alone, so every deployed chunk sat one line below what its
  // uploaded map described and Sentry refused to apply the map.
  it('leaves a chunk that already carries a Turbopack debug ID untouched', () => {
    dir = mkdtempSync(join(tmpdir(), 'sentry-inject-'))
    writeFileSync(join(dir, 'chunk.js'), chunk)
    writeFileSync(join(dir, 'chunk.js.map'), map)

    execFileSync(process.execPath, [cli, 'sourcemap', 'inject', dir], {
      env: { ...process.env, SENTRY_CLI_NO_TELEMETRY: '1' },
      stdio: 'pipe'
    })

    expect(readFileSync(join(dir, 'chunk.js'), 'utf8')).toBe(chunk)
    expect(
      JSON.parse(readFileSync(join(dir, 'chunk.js.map'), 'utf8')).sections[0]
        .offset
    ).toEqual({ line: 1, column: 0 })
    // Spawns a Node CLI: about a second idle, several under a loaded runner.
  }, 60_000)
})
