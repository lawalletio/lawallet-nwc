import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['node_modules', '.next', 'dist'],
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
          statements: 87,
          branches: 82,
          functions: 89,
          lines: 88
        },
        'lib/client/**': {
          statements: 65,
          branches: 57,
          functions: 61,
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
