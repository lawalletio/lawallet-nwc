import { defineConfig } from 'vitest/config'
import path from 'path'

// `.ts` tests that need a browser: everything else in a `.ts` file is server
// code and runs in plain Node, without happy-dom, jest-dom or IndexedDB.
const domTests = [
  'tests/unit/lib/client/**/*.test.ts',
  'tests/unit/components/**/*.test.ts',
  'tests/unit/app/api-docs-normalize-request.test.ts'
]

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
      // in on purpose: its production guard is a security control.
      exclude: [
        '**/*.d.ts',
        '**/*.config.*',
        'lib/generated/**',
        'components/ui/**',
        'lib/client/i18n/{en,es}/**',
        'plugins/_template/**'
      ],
      // A ratchet, not a target. Each floor is what the tree had when it was
      // last raised: a full `pnpm test:coverage` rewrites these numbers
      // whenever coverage goes up a whole point, and that edit gets
      // committed. Nothing lowers them.
      thresholds: {
        autoUpdate: Math.floor,
        statements: 59,
        branches: 51,
        functions: 52,
        lines: 61,
        // Server: the API routes and everything in lib that also runs there.
        'app/api/**': {
          statements: 87,
          branches: 81,
          functions: 87,
          lines: 89
        },
        'lib/!(client)/**': {
          statements: 88,
          branches: 82,
          functions: 89,
          lines: 89
        },
        'lib/client/**': {
          statements: 65,
          branches: 58,
          functions: 61,
          lines: 68
        },
        'components/**': {
          statements: 32,
          branches: 30,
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
