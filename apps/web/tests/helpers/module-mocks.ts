import { vi, type Mock } from 'vitest'
import type { AppConfig } from '@/lib/config'

/**
 * Shared factories for the two modules almost every server test replaces.
 *
 * `vi.mock` is hoisted above the imports, so a factory cannot close over a
 * top-level import; load the helper inside it:
 *
 *   vi.mock('@/lib/config', async () =>
 *     (await import('@/tests/helpers/module-mocks')).configMock({
 *       maintenance: { enabled: true }
 *     })
 *   )
 *   vi.mock('@/lib/logger', async () =>
 *     (await import('@/tests/helpers/module-mocks')).loggerMock()
 *   )
 *
 * `lib/logger.ts` calls `getConfig()` while it is being imported, so a test
 * that keeps the real logger and needs a specific config must mock
 * `@/lib/config` (hoisting takes care of the order). Mocking both, as above,
 * removes the dependency altogether.
 */

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K]
}

function merge<T>(base: T, overrides: DeepPartial<T>): T {
  const out = { ...base }
  for (const key of Object.keys(overrides) as (keyof T)[]) {
    const value = overrides[key]
    const current = base[key]
    out[key] =
      value && current && typeof value === 'object' && !Array.isArray(value)
        ? merge(current, value as DeepPartial<typeof current>)
        : (value as T[keyof T])
  }
  return out
}

/**
 * `@/lib/config` with the real defaults for the test environment, plus
 * `overrides` merged in. Both `getConfig()` and `getConfig(false)` return it.
 */
export async function configMock(overrides: DeepPartial<AppConfig> = {}) {
  const actual =
    await vi.importActual<typeof import('@/lib/config')>('@/lib/config')
  const config = merge(actual.getConfig(false), overrides)
  return { ...actual, getConfig: vi.fn(() => config) }
}

type LoggerSpies = Record<
  | 'fatal'
  | 'error'
  | 'warn'
  | 'info'
  | 'debug'
  | 'trace'
  | 'isLevelEnabled'
  | 'child',
  Mock
>

/**
 * `@/lib/logger` that logs nowhere. Every level is a spy shared by `logger`,
 * `createLogger()` and `child()`, so a test asserts on `logger.warn` whichever
 * of them the code under test used, also after `vi.resetAllMocks()`.
 * `withRequestLogging` returns the handler untouched.
 */
export function loggerMock(): {
  logger: LoggerSpies
  createLogger: Mock
  getCurrentReqId: Mock
  getOrCreateRequestId: Mock
  runWithRequestContext: <T>(ctx: unknown, fn: () => T) => T
  withRequestLogging: <T>(handler: T) => T
} {
  const logger: LoggerSpies = {
    fatal: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    isLevelEnabled: vi.fn(() => false),
    // An implementation, not `mockReturnValue`: it survives `mockReset`.
    child: vi.fn((): LoggerSpies => logger)
  }
  return {
    logger,
    createLogger: vi.fn(() => logger),
    getCurrentReqId: vi.fn(() => undefined),
    getOrCreateRequestId: vi.fn(() => 'test-req-id'),
    runWithRequestContext: (_ctx, fn) => fn(),
    withRequestLogging: handler => handler
  }
}
