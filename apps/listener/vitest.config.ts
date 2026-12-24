import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      // A ratchet, not a target: a full `COVERAGE_RATCHET=1 pnpm --filter
      // @lawallet-nwc/listener test:coverage` raises these in this file when
      // coverage has gone up (not the root `pnpm test:coverage`: Turbo strips
      // the variable). Opt-in, because vitest also rewrites them after a filtered run. They
      // sit at least half a point under the measurement and never move down.
      thresholds: {
        autoUpdate:
          !!process.env.COVERAGE_RATCHET &&
          ((measured, floor) => Math.max(floor, Math.floor(measured - 0.5))),
        statements: 71,
        branches: 64,
        functions: 70,
        lines: 73
      }
    }
  }
})
