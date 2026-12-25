import { defineConfig } from 'vitest/config'
import path from 'path'

// `.ts` tests that need a browser: everything else in a `.ts` file is server
// code and runs in plain Node, without happy-dom, jest-dom or IndexedDB.
const domTests = [
  'tests/unit/lib/client/**/*.test.ts',
  'tests/unit/components/**/*.test.ts',
  'tests/unit/app/api-docs-normalize-request.test.ts'
]

// Raising the floors is opt-in, and per workspace:
// `COVERAGE_RATCHET=1 pnpm --filter @lawallet-nwc/web test:coverage`. The root
// `pnpm test:coverage` goes through Turbo, which strips the variable (and a
// cache hit would skip the run anyway). Vitest also rewrites them after a run narrowed with a file filter or
// `--coverage.include`, where the numbers mean nothing, so it must not happen
// on its own. Floors sit at least half a point under the measurement, so a
// small unrelated change does not turn CI red, and never move down.
const ratchet =
  !!process.env.COVERAGE_RATCHET &&
  ((measured: number, floor: number) =>
    Math.max(floor, Math.floor(measured - 0.5)))

export default defineConfig({
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          setupFiles: ['./tests/setup.node.ts'],
          include: ['tests/**/*.test.ts'],
          exclude: domTests
        }
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'happy-dom',
          setupFiles: ['./tests/setup.ts'],
          include: ['tests/**/*.test.tsx', ...domTests]
        }
      }
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Every source file counts, tested or not: the number is the whole
      // app's, not the server's.
      include: [
        'app/**/*.{ts,tsx}',
        'components/**/*.{ts,tsx}',
        'lib/**/*.{ts,tsx}',
        'plugins/**/*.{ts,tsx}',
        'types/**/*.ts',
        '*.ts'
      ],
      // Only what has no behaviour of ours to test. `app/api/dev/**` stays
      // in on purpose: its production guard is a security control. In
      // `components/ui` the vendored shadcn primitives are out and the five
      // components of ours that live there are counted.
      exclude: [
        '**/*.d.ts',
        '**/*.config.*',
        'lib/generated/**',
        'components/ui/!(swipe-button|qr-scanner|input-with-qr-scanner|low-poly-avatar|copy-button).tsx',
        'lib/client/i18n/{en,es}/**',
        'plugins/_template/**'
      ],
      // A ratchet, not a target. A full run with `COVERAGE_RATCHET=1` (see
      // the top of this file) rewrites these numbers when coverage has gone
      // up, and that edit gets committed. Nothing lowers them.
      thresholds: {
        autoUpdate: ratchet,
        statements: 59,
        branches: 50,
        functions: 51,
        lines: 60,
        // Server: the API routes and everything in lib that also runs there
        // (all of lib but `lib/client/`; `lib/clients/` or `lib/client-x.ts`
        // would still land here).
        'app/api/**': {
          statements: 87,
          branches: 81,
          functions: 87,
          lines: 88
        },
        'lib/{!(client),client?*}/**': {
          statements: 87,
          branches: 81,
          functions: 88,
          lines: 88
        },
        'lib/client/**': {
          statements: 64,
          branches: 57,
          functions: 60,
          lines: 67
        },
        'components/**': {
          statements: 32,
          branches: 29,
          functions: 29,
          lines: 33
        }
      }
    }
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.')
    }
  }
})
