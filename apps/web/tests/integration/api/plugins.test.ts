import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { pluginStore } from '@/tests/helpers/plugin-store'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import {
  AuthenticationError,
  AuthorizationError,
  NotFoundError
} from '@/types/server/errors'
import { Permission, Role } from '@/lib/auth/permissions'

// What these tests protect: a plugin is third-party code behind an admin
// switch. Until the switch is on, none of its endpoints may answer; only a
// SETTINGS_WRITE caller may flip it; and the core routes around it keep
// answering whatever a plugin throws.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(),
  authenticateWithPermission: vi.fn()
}))

import { GET as listPlugins } from '@/app/api/plugins/route'
import { PATCH as togglePlugin } from '@/app/api/plugins/[plugin]/route'
import * as pluginRoutes from '@/app/api/plugins/[plugin]/[...path]/route'
import {
  authenticate,
  authenticateWithPermission
} from '@/lib/auth/unified-auth'
import {
  registerPlugin,
  unregisterPlugin,
  type LawalletPlugin
} from '@/plugins/index'

const SESSION = { pubkey: 'a'.repeat(64), role: Role.ADMIN, method: 'jwt' }
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

let store: ReturnType<typeof pluginStore>
const routes = vi.fn()

function plugin(overrides: Partial<LawalletPlugin> = {}): LawalletPlugin {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '0.0.1',
    configSchema: z.object({}).strict(),
    routes,
    ...overrides
  }
}

const toggle = (id: string, request: NextRequest) =>
  togglePlugin(request, createParamsPromise({ plugin: id }))

const setEnabled = (id: string, body: unknown) =>
  toggle(id, createNextRequest(`/api/plugins/${id}`, { method: 'PATCH', body }))

function call(
  id: string,
  path: string[],
  method: (typeof METHODS)[number] = 'GET'
) {
  const request = createNextRequest(`/api/plugins/${id}/${path.join('/')}`, {
    method
  })
  return {
    request,
    response: pluginRoutes[method](
      request,
      createParamsPromise({ plugin: id, path })
    )
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  store = pluginStore()
  unregisterPlugin('test-plugin')
  unregisterPlugin('other-plugin')
  routes.mockReset()
  routes.mockResolvedValue(NextResponse.json({ handled: true }))
  vi.mocked(authenticate).mockResolvedValue(SESSION as never)
  vi.mocked(authenticateWithPermission).mockResolvedValue(SESSION as never)
})

describe('GET /api/plugins', () => {
  const list = () =>
    (listPlugins as (request: Request) => Promise<Response>)(
      createNextRequest('/api/plugins')
    )

  it('answers 401 to a caller without a session and names no plugin', async () => {
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )
    registerPlugin(plugin())

    const res = await list()

    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('test-plugin')
  })

  it('lists every registered plugin with the state an admin left it in', async () => {
    registerPlugin(plugin({ description: 'A test plugin' }))
    registerPlugin(
      plugin({ id: 'other-plugin', name: 'Other', defaultEnabled: true })
    )
    store.setEnabled('test-plugin', true)
    store.setEnabled('other-plugin', false)

    const body = (await assertResponse(await list(), 200)) as {
      plugins: Array<{ id: string }>
    }

    expect(body.plugins).toEqual(
      expect.arrayContaining([
        {
          id: 'test-plugin',
          name: 'Test Plugin',
          version: '0.0.1',
          description: 'A test plugin',
          enabled: true
        },
        { id: 'other-plugin', name: 'Other', version: '0.0.1', enabled: false }
      ])
    )
  })

  it('reports the built-in badges plugin as off until an admin enables it', async () => {
    const body = (await assertResponse(await list(), 200)) as {
      plugins: Array<{ id: string; enabled: boolean }>
    }

    expect(body.plugins.find(p => p.id === 'badges')).toMatchObject({
      enabled: false
    })
  })
})

describe('PATCH /api/plugins/[plugin]', () => {
  const migrate = vi.fn()

  beforeEach(() => {
    migrate.mockReset()
    registerPlugin(plugin({ migrate }))
  })

  it.each([
    ['401 to a caller without a session', new AuthenticationError('No'), 401],
    [
      '403 to a caller without the settings:write permission',
      new AuthorizationError('No'),
      403
    ]
  ])(
    'answers %s and leaves the plugin as it was',
    async (_l, error, status) => {
      vi.mocked(authenticateWithPermission).mockRejectedValue(error)

      const res = await setEnabled('test-plugin', { enabled: true })

      expect(res.status).toBe(status)
      expect(store.settings.size).toBe(0)
      expect(migrate).not.toHaveBeenCalled()
    }
  )

  it('asks for the settings:write permission, not merely a session', async () => {
    await setEnabled('test-plugin', { enabled: true })

    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.any(Request),
      Permission.SETTINGS_WRITE
    )
  })

  it('answers 404 for a plugin that is not registered and stores nothing', async () => {
    const res = await setEnabled('ghost', { enabled: true })

    expect(res.status).toBe(404)
    expect(store.settings.size).toBe(0)
  })

  it.each([
    ['an empty object', {}],
    ['a string instead of a boolean', { enabled: 'true' }],
    ['a number instead of a boolean', { enabled: 1 }],
    ['null', null]
  ])('answers 400 to %s and leaves the plugin as it was', async (_l, body) => {
    const res = await setEnabled('test-plugin', body)

    expect(res.status).toBe(400)
    expect(store.settings.size).toBe(0)
    expect(migrate).not.toHaveBeenCalled()
  })

  it('answers 400 to a body that is not JSON', async () => {
    const res = await toggle(
      'test-plugin',
      new NextRequest('http://localhost:3000/api/plugins/test-plugin', {
        method: 'PATCH',
        body: '{enabled'
      })
    )

    expect(res.status).toBe(400)
    expect(store.settings.size).toBe(0)
  })

  it('enables a plugin: stores the flag, runs its setup once and opens its endpoints', async () => {
    expect((await call('test-plugin', ['items']).response).status).toBe(404)

    const body = await assertResponse(
      await setEnabled('test-plugin', { enabled: true }),
      200
    )

    expect(body).toEqual({ id: 'test-plugin', enabled: true })
    expect(store.settings.get('plugin.test-plugin.enabled')).toBe('true')
    expect(migrate).toHaveBeenCalledTimes(1)
    expect((await call('test-plugin', ['items']).response).status).toBe(200)
  })

  it('disables a plugin: stores the flag, skips its setup and closes its endpoints', async () => {
    store.setEnabled('test-plugin', true)

    const body = await assertResponse(
      await setEnabled('test-plugin', { enabled: false }),
      200
    )

    expect(body).toEqual({ id: 'test-plugin', enabled: false })
    expect(store.settings.get('plugin.test-plugin.enabled')).toBe('false')
    expect(migrate).not.toHaveBeenCalled()
    expect((await call('test-plugin', ['items']).response).status).toBe(404)
    expect(routes).not.toHaveBeenCalled()
  })

  it('tells the enabled plugins which plugin was toggled', async () => {
    const onToggle = vi.fn()
    registerPlugin(
      plugin({
        id: 'other-plugin',
        defaultEnabled: true,
        hooks: { 'plugin:toggled': onToggle }
      })
    )

    await setEnabled('test-plugin', { enabled: true })

    await vi.waitFor(() =>
      expect(onToggle).toHaveBeenCalledExactlyOnceWith({
        pluginId: 'test-plugin',
        enabled: true
      })
    )
  })

  it('still answers 200 when a plugin listening to the toggle throws', async () => {
    registerPlugin(
      plugin({
        id: 'other-plugin',
        defaultEnabled: true,
        hooks: {
          'plugin:toggled': () => {
            throw new Error('listener bug')
          }
        }
      })
    )

    const res = await setEnabled('test-plugin', { enabled: true })

    expect(res.status).toBe(200)
    expect(store.settings.get('plugin.test-plugin.enabled')).toBe('true')
  })

  it('answers 500 without the plugin’s own error text when its setup fails', async () => {
    migrate.mockRejectedValue(new Error('relation "secret_table" missing'))

    const res = await setEnabled('test-plugin', { enabled: true })

    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret_table')
  })

  // The flag is stored before the setup runs, and nothing takes it back.
  it.fails('leaves a plugin off when its setup fails', async () => {
    migrate.mockRejectedValue(new Error('no such table'))

    await setEnabled('test-plugin', { enabled: true })

    expect(store.settings.get('plugin.test-plugin.enabled')).not.toBe('true')
  })
})

describe('/api/plugins/[plugin]/[...path]', () => {
  it.each(METHODS)(
    'answers 404 to %s on a plugin that is not registered',
    async method => {
      const res = await call('ghost', ['items'], method).response

      expect(res.status).toBe(404)
    }
  )

  it.each(METHODS)(
    'answers 404 to %s on a disabled plugin without running its handler',
    async method => {
      registerPlugin(plugin())

      const res = await call('test-plugin', ['items'], method).response

      expect(res.status).toBe(404)
      expect(routes).not.toHaveBeenCalled()
    }
  )

  it('answers 404 for a plugin an admin switched off although it is on by default', async () => {
    registerPlugin(plugin({ defaultEnabled: true }))
    store.setEnabled('test-plugin', false)

    const res = await call('test-plugin', ['items']).response

    expect(res.status).toBe(404)
    expect(routes).not.toHaveBeenCalled()
  })

  it('answers the same 404 for a disabled plugin as for an unknown one', async () => {
    registerPlugin(plugin())

    const disabled = await call('test-plugin', ['items']).response
    const unknown = await call('ghost', ['items']).response

    // A different body would tell an anonymous caller what is installed.
    expect(await disabled.json()).toEqual(await unknown.json())
  })

  it('answers 404 for an enabled plugin that declares no routes', async () => {
    registerPlugin(plugin({ routes: undefined, defaultEnabled: true }))

    const res = await call('test-plugin', ['items']).response

    expect(res.status).toBe(404)
  })

  it.each(METHODS)(
    'hands a %s request, its method and its sub-path to the enabled plugin',
    async method => {
      registerPlugin(plugin())
      store.setEnabled('test-plugin', true)

      const { request, response } = call('test-plugin', ['items', '42'], method)
      const body = await assertResponse(await response, 200)

      expect(body).toEqual({ handled: true })
      expect(routes).toHaveBeenCalledExactlyOnceWith(request, {
        method,
        path: ['items', '42']
      })
    }
  )

  it('runs only the addressed plugin’s handler', async () => {
    const otherRoutes = vi.fn()
    registerPlugin(plugin())
    registerPlugin(
      plugin({ id: 'other-plugin', routes: otherRoutes, defaultEnabled: true })
    )
    store.setEnabled('test-plugin', true)

    await call('test-plugin', ['items']).response

    expect(routes).toHaveBeenCalledTimes(1)
    expect(otherRoutes).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown sub-path', new NotFoundError('Unknown endpoint'), 404],
    ['a missing session', new AuthenticationError('No'), 401],
    ['a missing permission', new AuthorizationError('No'), 403]
  ])(
    'answers the status the plugin declares for %s',
    async (_label, error, status) => {
      registerPlugin(plugin())
      store.setEnabled('test-plugin', true)
      routes.mockRejectedValue(error)

      const res = await call('test-plugin', ['nope']).response

      expect(res.status).toBe(status)
    }
  )

  it('answers 500 without the error text when a plugin handler crashes', async () => {
    registerPlugin(plugin())
    store.setEnabled('test-plugin', true)
    routes.mockRejectedValue(new Error('plugin bug at /srv/app/secret.ts'))

    const res = await call('test-plugin', ['items']).response

    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret.ts')
  })
})
