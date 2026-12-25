import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Permission } from '@/lib/auth/permissions'
import type { LawalletPluginClient } from '@/plugins/_runtime/client-registry'

const Icon = () => null

const badges: LawalletPluginClient = {
  id: 'badges',
  navItems: [
    {
      title: 'Badges',
      href: '/admin/plugins/badges',
      icon: Icon,
      group: 'platform'
    }
  ],
  Page: () => <p>Badges page</p>
}

const audit: LawalletPluginClient = {
  id: 'audit',
  navItems: [
    {
      title: 'Audit',
      href: '/admin/plugins/audit',
      icon: Icon,
      group: 'system',
      permission: Permission.ACTIVITY_READ
    },
    {
      title: 'Reports',
      href: '/admin/plugins/audit',
      icon: Icon,
      group: 'platform'
    }
  ]
}

// The registry is module state: every test starts from an empty one.
let registry: typeof import('@/plugins/_runtime/client-registry')

beforeEach(async () => {
  vi.resetModules()
  registry = await import('@/plugins/_runtime/client-registry')
})

const titles = (group: 'platform' | 'system', enabled: string[]) =>
  registry.pluginNavItems(group, new Set(enabled)).map(item => item.title)

describe('client plugin registry', () => {
  it('knows no plugin until one registers', () => {
    expect(registry.listPluginClients()).toEqual([])
    expect(registry.getPluginClient('badges')).toBeUndefined()
  })

  it('hands the page host the plugin registered under an id', () => {
    registry.registerPluginClient(badges)
    registry.registerPluginClient(audit)

    expect(registry.getPluginClient('badges')).toBe(badges)
    expect(registry.getPluginClient('ghost')).toBeUndefined()
    expect(registry.listPluginClients()).toEqual([badges, audit])
  })

  it('keeps one entry per id, the last one registered', () => {
    const replacement = { ...badges, navItems: [] }
    registry.registerPluginClient(badges)
    registry.registerPluginClient(replacement)

    expect(registry.listPluginClients()).toEqual([replacement])
  })
})

describe('pluginNavItems', () => {
  beforeEach(() => {
    registry.registerPluginClient(badges)
    registry.registerPluginClient(audit)
    registry.registerPluginClient({ id: 'headless' })
  })

  it('contributes nothing to the sidebar for a plugin that is not enabled', () => {
    expect(titles('platform', [])).toEqual([])
    expect(titles('platform', ['audit'])).toEqual(['Reports'])
  })

  it('puts each entry of the enabled plugins in the sidebar group it asked for', () => {
    expect(titles('platform', ['badges', 'audit'])).toEqual([
      'Badges',
      'Reports'
    ])
    expect(titles('system', ['badges', 'audit'])).toEqual(['Audit'])
  })

  it('keeps the permission an entry declares so the sidebar can gate it', () => {
    const [item] = registry.pluginNavItems('system', new Set(['audit']))

    expect(item.permission).toBe(Permission.ACTIVITY_READ)
  })

  it('accepts an enabled plugin that ships no sidebar entry', () => {
    expect(titles('platform', ['headless', 'badges'])).toEqual(['Badges'])
  })

  it('ignores an enabled id that has no client manifest', () => {
    expect(titles('platform', ['server-only'])).toEqual([])
  })
})

describe('plugins/client entry point', () => {
  it('registers the built-in badges UI with a page and a sidebar entry', async () => {
    const entry = await import('@/plugins/client')

    expect(entry.getPluginClient('badges')?.Page).toBeTypeOf('function')
    expect(
      entry
        .pluginNavItems('platform', new Set(['badges']))
        .map(item => item.href)
    ).toEqual(['/admin/plugins/badges'])
  })
})
