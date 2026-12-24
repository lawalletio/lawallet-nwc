import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: true },
    jwt: { secret: 'x'.repeat(40) }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { getConfig } from '@/lib/config'
import { createLogger, logger, withRequestLogging } from '@/lib/logger'

// The helper is what every new server test leans on, so a wrong default here
// would be wrong everywhere.
describe('shared config and logger mocks', () => {
  it('overrides only the named keys and keeps the real test defaults', () => {
    const config = getConfig()

    expect(config.maintenance.enabled).toBe(true)
    expect(config.jwt.secret).toBe('x'.repeat(40))
    // Sibling of an overridden key, and an untouched section.
    expect(config.jwt.enabled).toBe(false)
    expect(config.requestLimits.maxJsonSize).toBe(102400)
    expect(getConfig(false)).toBe(config)
  })

  it('hands every logger flavour the same spies', () => {
    createLogger({ module: 'x' }).warn('a')
    logger.child({ reqId: '1' }).warn('b')

    expect(logger.warn).toHaveBeenCalledTimes(2)
  })

  it('still hands out the logger after every mock was reset', () => {
    vi.resetAllMocks()

    createLogger({ module: 'x' }).child({ reqId: '1' }).warn('a')

    expect(logger.child({})).toBe(logger)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('leaves a wrapped route handler as it was', () => {
    const handler = async () => new Response('ok')

    expect(withRequestLogging(handler)).toBe(handler)
  })
})
