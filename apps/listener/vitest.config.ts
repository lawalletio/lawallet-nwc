import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      // A ratchet, not a target: `test:coverage` raises these in this file
      // whenever coverage goes up. They sit at least half a point under the
      // measurement and never move down.
      thresholds: {
        autoUpdate: (measured, floor) =>
          Math.max(floor, Math.floor(measured - 0.5)),
        statements: 71,
        branches: 64,
        functions: 70,
        lines: 73
      }
    }
  }
})
