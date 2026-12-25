import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { pluginStore } from '@/tests/helpers/plugin-store'
import type { LawalletPlugin } from '@/plugins/_runtime/types'
import { registerPlugin, unregisterPlugin } from '@/plugins/_runtime/registry'
import {
  enabledPlugins,
  isPluginEnabled,
  listPluginStates,
  setPluginEnabled
} from '@/plugins/_runtime/loader'

// Complements tests/unit/lib/plugins-runtime.test.ts (default vs stored flag,
// migrate on enable): the cases around a plugin that is not there, and a
// toggle being visible to the very next read.

function plugin(overrides: Partial<LawalletPlugin> = {}): LawalletPlugin {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '0.0.1',
    configSchema: z.object({}).strict(),
    ...overrides
  }
}

let store: ReturnType<typeof pluginStore>

beforeEach(() => {
  resetPrismaMock()
  store = pluginStore()
  unregisterPlugin('test-plugin')
  unregisterPlugin('other-plugin')
})

describe('plugin enabled state', () => {
  it('reports a plugin that is not registered as disabled even with a stored "true"', async () => {
    store.setEnabled('removed-plugin', true)

    expect(await isPluginEnabled('removed-plugin')).toBe(false)
  })

  it('lists and enables nothing when no plugin is registered', async () => {
    store.setEnabled('removed-plugin', true)

    expect(await listPluginStates()).toEqual([])
    expect(await enabledPlugins()).toEqual([])
  })

  it.each(['TRUE', '1', 'yes', ''])(
    'counts a stored flag of "%s" as disabled',
    async value => {
      registerPlugin(plugin({ defaultEnabled: true }))
      store.settings.set('plugin.test-plugin.enabled', value)

      expect(await isPluginEnabled('test-plugin')).toBe(false)
      expect(await listPluginStates()).toMatchObject([{ enabled: false }])
    }
  )

  it('hands hook dispatch only the plugins that are on, by flag or by default', async () => {
    const byFlag = plugin()
    const byDefault = plugin({ id: 'other-plugin', defaultEnabled: true })
    registerPlugin(byFlag)
    registerPlugin(byDefault)
    registerPlugin(plugin({ id: 'off-plugin' }))
    store.setEnabled('test-plugin', true)

    const enabled = await enabledPlugins()
    unregisterPlugin('off-plugin')

    expect(enabled).toEqual([byFlag, byDefault])
  })

  it('makes a toggle visible to the very next read, in both directions', async () => {
    registerPlugin(plugin())
    expect(await isPluginEnabled('test-plugin')).toBe(false)

    await setPluginEnabled('test-plugin', true)
    expect(await isPluginEnabled('test-plugin')).toBe(true)

    await setPluginEnabled('test-plugin', false)
    expect(await isPluginEnabled('test-plugin')).toBe(false)
    expect(store.settings.get('plugin.test-plugin.enabled')).toBe('false')
  })

  it('stores nothing for a plugin that is not registered', async () => {
    await expect(setPluginEnabled('ghost', true)).rejects.toThrow(
      /Unknown plugin/
    )

    expect(store.settings.size).toBe(0)
  })
})
