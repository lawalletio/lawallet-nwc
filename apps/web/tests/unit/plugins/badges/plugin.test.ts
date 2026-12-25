import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { pluginStore } from '@/tests/helpers/plugin-store'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'
import { Permission, Role } from '@/lib/auth/permissions'

// The reference plugin, exercised the way production reaches it: its endpoints
// through the core catch-all route, its hook through the hook dispatcher.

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

import * as pluginRoutes from '@/app/api/plugins/[plugin]/[...path]/route'
import {
  authenticate,
  authenticateWithPermission
} from '@/lib/auth/unified-auth'
import { logger } from '@/lib/logger'
import { dispatchHook } from '@/plugins/index'
import { badgesPlugin } from '@/plugins/badges/plugin'

const SESSION = { pubkey: 'a'.repeat(64), role: Role.USER, method: 'jwt' }
const ALICE = 'b'.repeat(64)
const NOW = new Date('2026-03-01T10:00:00.000Z')

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

let store: ReturnType<typeof pluginStore>

function badges(method: Method, path: string[], body?: unknown) {
  return pluginRoutes[method](
    createNextRequest(`/api/plugins/badges/${path.join('/')}`, {
      method,
      body
    }),
    createParamsPromise({ plugin: 'badges', path })
  )
}

const listAwards = () => badges('GET', ['awards'])
const grant = (body: unknown) => badges('POST', ['awards'], body)

const paid = (userId: string) =>
  dispatchHook('invoice:paid', {
    invoiceId: 'inv-1',
    paymentHash: 'hash-1',
    amountSats: 2100,
    purpose: 'registration',
    userId
  })

/** The pubkey of each account: `user-1` → `1111…`. */
const pubkeyOf = (userId: string) => userId.slice(-1).repeat(64)

/** The award rows the plugin has stored. */
const awards = () =>
  store.records({ pluginId: 'badges', kind: 'award' }).map(row => row.data)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  store = pluginStore()
  store.setEnabled('badges', true)
  for (const find of ['findUnique', 'findUniqueOrThrow', 'findFirst'] as const)
    vi.mocked(prismaMock.user[find]).mockImplementation((async (args: {
      where: { id: string }
    }) => ({
      id: args.where.id,
      pubkey: pubkeyOf(args.where.id)
    })) as never)
  vi.mocked(authenticate).mockResolvedValue(SESSION as never)
  vi.mocked(authenticateWithPermission).mockResolvedValue(SESSION as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('badges manifest', () => {
  it('ships switched off, so a deployment opts in', () => {
    expect(badgesPlugin.defaultEnabled).toBe(false)
  })

  it('parses an absent config to auto-award on payment', () => {
    expect(badgesPlugin.configSchema.parse({})).toEqual({
      autoAwardOnPayment: true
    })
  })

  it('rejects a config key it does not know', () => {
    expect(
      badgesPlugin.configSchema.safeParse({ autoAward: false }).success
    ).toBe(false)
  })
})

describe('badges endpoints while the plugin is disabled', () => {
  it.each([
    ['GET', undefined],
    ['POST', { pubkey: ALICE, badge: 'founder' }]
  ] as const)(
    'answers 404 to %s /awards and neither authenticates nor stores',
    async (method, body) => {
      store.setEnabled('badges', false)

      const res = await badges(method, ['awards'], body)

      expect(res.status).toBe(404)
      expect(authenticate).not.toHaveBeenCalled()
      expect(authenticateWithPermission).not.toHaveBeenCalled()
      expect(awards()).toEqual([])
    }
  )
})

describe('GET /api/plugins/badges/awards', () => {
  it('answers 401 to a caller without a session and shows no award', async () => {
    vi.mocked(authenticate).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )
    await grant({ pubkey: ALICE, badge: 'founder' })

    const res = await listAwards()

    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('founder')
  })

  it('lists the awards to any signed-in user, without the users:write permission', async () => {
    await grant({ pubkey: ALICE, badge: 'founder', reason: 'Day one' })
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const body = await assertResponse(await listAwards(), 200)

    expect(body).toEqual({
      awards: [
        {
          pubkey: ALICE,
          badge: 'founder',
          reason: 'Day one',
          awardedAt: NOW.toISOString()
        }
      ]
    })
  })

  it('lists the newest award first', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })
    await grant({ pubkey: ALICE, badge: 'speaker' })

    const body = (await assertResponse(await listAwards(), 200)) as {
      awards: Array<{ badge: string }>
    }

    expect(body.awards.map(a => a.badge)).toEqual(['speaker', 'founder'])
  })

  it('never shows what another plugin stored under the same kind and key', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })
    store.seed('other-plugin', 'award', `${ALICE}:founder`, {
      pubkey: ALICE,
      badge: 'not-a-badges-row',
      awardedAt: NOW.toISOString()
    })

    const text = await (await listAwards()).text()

    expect(text).toContain('founder')
    expect(text).not.toContain('not-a-badges-row')
  })

  it('never shows its own records of another kind', async () => {
    store.seed('badges', 'config', 'main', {
      pubkey: ALICE,
      badge: 'config-row',
      awardedAt: NOW.toISOString()
    })

    expect(await assertResponse(await listAwards(), 200)).toEqual({
      awards: []
    })
  })

  it('leaves out a stored award that no longer matches the award shape', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })
    store.seed('badges', 'award', 'corrupt', { badge: 42 })

    const body = (await assertResponse(await listAwards(), 200)) as {
      awards: Array<{ badge: string }>
    }

    expect(body.awards.map(a => a.badge)).toEqual(['founder'])
  })
})

describe('POST /api/plugins/badges/awards', () => {
  it('asks for the users:write permission, not merely a session', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })

    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.any(Request),
      Permission.USERS_WRITE
    )
  })

  it.each([
    ['401 to a caller without a session', new AuthenticationError('No'), 401],
    [
      '403 to a signed-in user without users:write',
      new AuthorizationError('No'),
      403
    ]
  ])('answers %s and awards nothing', async (_label, error, status) => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(error)

    const res = await grant({ pubkey: ALICE, badge: 'founder' })

    expect(res.status).toBe(status)
    expect(awards()).toEqual([])
  })

  it('awards the badge and answers 201', async () => {
    const body = await assertResponse(
      await grant({ pubkey: ALICE, badge: 'founder', reason: 'Day one' }),
      201
    )

    expect(body).toEqual({ success: true })
    expect(awards()).toEqual([
      {
        pubkey: ALICE,
        badge: 'founder',
        reason: 'Day one',
        awardedAt: NOW.toISOString()
      }
    ])
  })

  it('keeps one award when the same badge is granted to the same member twice', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })
    const res = await grant({ pubkey: ALICE, badge: 'founder' })

    expect(res.status).toBe(201)
    expect(awards()).toHaveLength(1)
  })

  it('keeps the awards of two members and of two badges apart', async () => {
    await grant({ pubkey: ALICE, badge: 'founder' })
    await grant({ pubkey: ALICE, badge: 'speaker' })
    await grant({ pubkey: 'c'.repeat(64), badge: 'founder' })

    expect(awards()).toHaveLength(3)
  })

  it.each([
    ['no pubkey', { badge: 'founder' }],
    ['an empty pubkey', { pubkey: '', badge: 'founder' }],
    ['no badge', { pubkey: ALICE }],
    ['an empty badge', { pubkey: ALICE, badge: '' }],
    [
      'a badge longer than 64 characters',
      { pubkey: ALICE, badge: 'x'.repeat(65) }
    ],
    [
      'a reason longer than 200 characters',
      { pubkey: ALICE, badge: 'founder', reason: 'x'.repeat(201) }
    ],
    ['a list instead of an object', [{ pubkey: ALICE, badge: 'founder' }]]
  ])('answers 400 to %s and awards nothing', async (_label, body) => {
    const res = await grant(body)

    expect(res.status).toBe(400)
    expect(awards()).toEqual([])
  })

  it('answers 400 to a body that is not JSON and awards nothing', async () => {
    const res = await pluginRoutes.POST(
      new NextRequest('http://localhost:3000/api/plugins/badges/awards', {
        method: 'POST',
        body: '{pubkey'
      }),
      createParamsPromise({ plugin: 'badges', path: ['awards'] })
    )

    expect(res.status).toBe(400)
    expect(awards()).toEqual([])
  })
})

describe('badges sub-paths it does not declare', () => {
  it.each([
    ['GET', ['members']],
    ['GET', ['awards-export']],
    ['DELETE', ['awards']],
    ['PUT', ['awards']],
    ['PATCH', ['awards']]
  ] as const)('answers 404 to %s /%s', async (method, path) => {
    await grant({ pubkey: ALICE, badge: 'founder' })

    const res = await badges(method, [...path])

    expect(res.status).toBe(404)
    expect(awards()).toHaveLength(1)
  })
})

describe('badges invoice:paid hook', () => {
  it('awards the first-payment badge to the user who paid', async () => {
    await paid('user-1')

    expect(awards()).toEqual([
      expect.objectContaining({
        badge: 'first-payment',
        reason: 'Paid an invoice',
        awardedAt: NOW.toISOString()
      })
    ])
  })

  // The event carries the account id and the hook stores it as the pubkey, so
  // this award and one granted by hand look like two different people.
  it.fails(
    'stores the holder as a pubkey, like an award granted by hand',
    async () => {
      await paid('user-1')

      expect(awards()).toEqual([
        expect.objectContaining({
          pubkey: pubkeyOf('user-1')
        })
      ])
    }
  )

  it('awards nothing while the plugin is disabled', async () => {
    store.setEnabled('badges', false)

    await paid('user-1')

    expect(awards()).toEqual([])
  })

  it('keeps a single first-payment award when the event is replayed', async () => {
    await paid('user-1')
    await paid('user-1')
    await paid('user-1')

    expect(awards()).toHaveLength(1)
  })

  it('awards each paying user their own badge', async () => {
    await paid('user-1')
    await paid('user-2')

    expect(
      new Set(awards().map(a => (a as { pubkey: string }).pubkey)).size
    ).toBe(2)
  })

  // Correct behaviour: a "first-payment" award keeps the date of the first
  // payment. Today every later payment (or replay) overwrites `awardedAt`.
  it.fails(
    'keeps the date of the first payment when the user pays again',
    async () => {
      await paid('user-1')
      vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'))
      await paid('user-1')

      expect(awards()).toEqual([
        expect.objectContaining({ awardedAt: NOW.toISOString() })
      ])
    }
  )

  it('does not fail the payment when the award cannot be stored, and logs which plugin failed', async () => {
    vi.mocked(prismaMock.pluginRecord.upsert).mockRejectedValue(
      new Error('db down')
    )

    await expect(paid('user-1')).resolves.toBeUndefined()

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ hook: 'invoice:paid', pluginId: 'badges' }),
      'plugins.hook_failed'
    )
  })
})
