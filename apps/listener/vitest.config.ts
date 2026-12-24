import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      // A ratchet, not a target: the floor is what the tree has today, and
      // `test:coverage` raises it in this file whenever coverage goes up.
      thresholds: {
        autoUpdate: Math.floor,
        statements: 72,
        branches: 65,
        functions: 71,
        lines: 74
      }
    }
  }
})
