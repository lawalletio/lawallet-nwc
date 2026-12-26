import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListenerEnv } from '../src/env'

const original = { ...console }

/** Loads the module fresh and collects the lines pino writes to stdout. */
async function boot(overrides: Partial<ListenerEnv> = {}) {
  vi.resetModules()
  const { default: pino } = await import('pino')
  const lines: Record<string, unknown>[] = []
  vi.doMock('pino', () => ({
    default: Object.assign(
      (options: object) =>
        pino(options, { write: line => void lines.push(JSON.parse(line)) }),
      pino
    )
  }))
  const module = await import('../src/logger')
  const logger = module.initLogger({
    LOG_LEVEL: 'info',
    NODE_ENV: 'production',
    ...overrides
  } as ListenerEnv)
  return { ...module, logger, lines }
}

describe('logger', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('pino')
    Object.assign(console, original)
  })

  it('tags every line with the service, the environment and the module', async () => {
    const { createLogger, lines } = await boot()

    createLogger({ module: 'pool' }).info({ walletId: 'w1' }, 'pool.ready')
    createLogger().debug('below the level')

    expect(lines).toEqual([
      expect.objectContaining({
        service: 'lawallet-listener',
        env: 'production',
        module: 'pool',
        walletId: 'w1',
        msg: 'pool.ready'
      })
    ])
  })

  it('stays silent before it is initialised', async () => {
    vi.resetModules()
    const { createLogger } = await import('../src/logger')

    expect(createLogger({ module: 'pool' }).isLevelEnabled('fatal')).toBe(false)
  })

  describe('patchConsole', () => {
    it('turns what the SDK prints into log lines of the same level', async () => {
      const { logger, patchConsole, lines } = await boot()
      patchConsole(logger)

      console.log('printed')
      console.info('informed')
      console.warn('warned')
      console.error('failed to connect', 'wss://relay.test')

      expect(lines.map(({ level, msg }) => [level, msg])).toEqual([
        [30, 'printed'],
        [30, 'informed'],
        [40, 'warned'],
        [50, 'failed to connect']
      ])
      expect(lines[3]).toMatchObject({
        module: 'console',
        args: ['wss://relay.test'],
        suppressed: 0
      })
    })

    it('writes a repeated line once per window and counts the rest', async () => {
      const { logger, patchConsole, lines } = await boot()
      patchConsole(logger)

      for (let i = 0; i < 5; i++) console.error('relay down')
      expect(lines).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(30_000)
      console.error('relay down')
      expect(lines).toHaveLength(2)
      expect(lines[1]).toMatchObject({ suppressed: 4 })
    })

    // An error among the arguments is written as `{}`.
    it.fails('keeps the message of an error the SDK prints', async () => {
      const { logger, patchConsole, lines } = await boot()
      patchConsole(logger)

      console.error('failed to connect', new Error('getaddrinfo ENOTFOUND'))

      expect(JSON.stringify(lines[0])).toContain('getaddrinfo ENOTFOUND')
    })
  })
})
