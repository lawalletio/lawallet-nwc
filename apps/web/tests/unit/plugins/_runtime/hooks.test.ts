import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { z } from 'zod'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { pluginStore } from '@/tests/helpers/plugin-store'
import type { LawalletPlugin } from '@/plugins/_runtime/types'

// Complements tests/unit/lib/plugins-runtime.test.ts (dispatch to enabled
// subscribers, a throwing handler never propagates, after() registration):
// what the dispatcher does around a failure, and with a logger it cannot use.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { logger } from '@/lib/logger'
import { registerPlugin, unregisterPlugin } from '@/plugins/_runtime/registry'
import { dispatchHook } from '@/plugins/_runtime/hooks'

const TOGGLED = { pluginId: 'x', enabled: true }

function plugin(overrides: Partial<LawalletPlugin> = {}): LawalletPlugin {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '0.0.1',
    configSchema: z.object({}).strict(),
    defaultEnabled: true,
    ...overrides
  }
}

// The dispatcher loads its logger on the first dispatch and keeps it: do that
// before a test below replaces the module.
beforeAll(async () => {
  resetPrismaMock()
  pluginStore()
  await dispatchHook('plugin:toggled', TOGGLED)
})

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  pluginStore()
  unregisterPlugin('test-plugin')
  unregisterPlugin('other-plugin')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('dispatchHook', () => {
  it('runs the other plugins’ handlers when one throws, and logs which plugin failed', async () => {
    const healthy = vi.fn()
    const failure = new Error('plugin bug')
    registerPlugin(
      plugin({
        hooks: {
          'plugin:toggled': () => {
            throw failure
          }
        }
      })
    )
    registerPlugin(
      plugin({ id: 'other-plugin', hooks: { 'plugin:toggled': healthy } })
    )

    await dispatchHook('plugin:toggled', TOGGLED)

    expect(healthy).toHaveBeenCalledExactlyOnceWith(TOGGLED)
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { hook: 'plugin:toggled', pluginId: 'test-plugin', err: failure },
      'plugins.hook_failed'
    )
  })

  it('treats a handler that rejects like one that throws', async () => {
    registerPlugin(
      plugin({
        hooks: { 'invoice:paid': () => Promise.reject(new Error('later')) }
      })
    )

    await expect(
      dispatchHook('invoice:paid', {} as never)
    ).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'test-plugin' }),
      'plugins.hook_failed'
    )
  })

  it('waits for a slow handler before resolving', async () => {
    let finished = false
    registerPlugin(
      plugin({
        hooks: {
          'plugin:toggled': async () => {
            await new Promise(resolve => setTimeout(resolve, 5))
            finished = true
          }
        }
      })
    )

    await dispatchHook('plugin:toggled', TOGGLED)

    expect(finished).toBe(true)
  })

  it('calls only the handler of the hook that fired', async () => {
    const onPaid = vi.fn()
    const onToggled = vi.fn()
    registerPlugin(plugin({ hooks: { 'invoice:paid': onPaid } }))
    registerPlugin(
      plugin({ id: 'other-plugin', hooks: { 'plugin:toggled': onToggled } })
    )
    // A plugin with no hooks at all must not break the dispatch either.
    registerPlugin(plugin({ id: 'hookless' }))

    await dispatchHook('plugin:toggled', TOGGLED)
    unregisterPlugin('hookless')

    expect(onToggled).toHaveBeenCalledTimes(1)
    expect(onPaid).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('runs no handler, resolves and logs when the plugin states cannot be read', async () => {
    const handler = vi.fn()
    const failure = new Error('db down')
    registerPlugin(plugin({ hooks: { 'plugin:toggled': handler } }))
    vi.mocked(prismaMock.settings.findMany).mockRejectedValue(failure)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      dispatchHook('plugin:toggled', TOGGLED)
    ).resolves.toBeUndefined()

    expect(handler).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { hook: 'plugin:toggled', err: failure },
      'plugins.dispatch_failed'
    )
  })
})

// Emit sites are imported by tests that partially mock `@/lib/logger`; the
// dispatcher must keep its guarantees with whatever logger module it finds.
describe('dispatchHook without a usable logger', () => {
  async function runtimeWithLogger(factory: () => object) {
    vi.resetModules()
    vi.doMock('@/lib/logger', factory)
    const registry = await import('@/plugins/_runtime/registry')
    const hooks = await import('@/plugins/_runtime/hooks')
    return { ...registry, ...hooks }
  }

  const brokenLoggers: Array<[string, () => object]> = [
    ['exports no createLogger', () => ({ createLogger: undefined })],
    [
      'fails to load',
      () => {
        throw new Error('logger needs config')
      }
    ]
  ]

  it.each(brokenLoggers)(
    'still isolates a throwing handler and runs the others when the logger module %s',
    async (_label, factory) => {
      const runtime = await runtimeWithLogger(factory)
      const healthy = vi.fn()
      runtime.registerPlugin(
        plugin({
          hooks: {
            'plugin:toggled': () => {
              throw new Error('plugin bug')
            }
          }
        })
      )
      runtime.registerPlugin(
        plugin({ id: 'other-plugin', hooks: { 'plugin:toggled': healthy } })
      )

      await expect(
        runtime.dispatchHook('plugin:toggled', TOGGLED)
      ).resolves.toBeUndefined()

      expect(healthy).toHaveBeenCalledExactlyOnceWith(TOGGLED)
    }
  )

  it('still resolves when the plugin states cannot be read and there is no logger', async () => {
    const runtime = await runtimeWithLogger(() => ({ createLogger: undefined }))
    const handler = vi.fn()
    runtime.registerPlugin(plugin({ hooks: { 'plugin:toggled': handler } }))
    vi.mocked(prismaMock.settings.findMany).mockRejectedValue(
      new Error('db down')
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      runtime.dispatchHook('plugin:toggled', TOGGLED)
    ).resolves.toBeUndefined()

    expect(handler).not.toHaveBeenCalled()
  })
})
