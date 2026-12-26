import { beforeEach, describe, expect, it, vi } from 'vitest'
import { assertResponse, createNextRequest } from '@/tests/helpers/api-helpers'
import {
  createCardDesignFixture,
  createCardFixture,
  createUserFixture
} from '@/tests/helpers/fixtures'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const SECRET = 'test-secret-32-characters-long-xx'
const INSTANCE = 'https://app.example.com'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 },
    jwt: { enabled: true, secret: 'test-secret-32-characters-long-xx' }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/auth/resolve-role', () => ({ resolveRole: vi.fn() }))
vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async () => ({ endpoint: 'https://app.example.com' }))
}))

import { GET as getCard } from '@/app/api/cards/[id]/route'
import { GET as listCards } from '@/app/api/cards/route'
import { GET as listUserCards } from '@/app/api/users/[userId]/cards/route'
import { GET as listWalletCards } from '@/app/api/wallet/cards/route'
import { PATCH as updateWalletCard } from '@/app/api/wallet/cards/[id]/route'
import { mintDeviceToken } from '@/lib/auth/device-token'
import { Permission, Role } from '@/lib/auth/permissions'
import { resolveRole } from '@/lib/auth/resolve-role'
import { createJwtToken } from '@/lib/jwt'

const PUBKEY = 'a'.repeat(64)
const ISSUER = 'b'.repeat(64)
const CODE = 'the-activation-code'
const user = createUserFixture({ pubkey: PUBKEY })
const card = {
  ...createCardFixture({ otc: CODE, userId: user.id }),
  design: createCardDesignFixture(),
  ntag424: { cid: 'CID', ctr: 1, createdAt: new Date() },
  user: { pubkey: PUBKEY, lightningAddresses: [] }
}

const session = () =>
  createJwtToken({ userId: user.id, pubkey: PUBKEY }, SECRET, {
    issuer: 'lawallet-nwc',
    audience: 'lawallet-users'
  })
const device = (role: Role, scopes: Permission[]) =>
  mintDeviceToken({
    pubkey: PUBKEY,
    userId: user.id,
    role,
    scopes,
    jti: 'device-token-id',
    issuer: ISSUER,
    expiresIn: '1h',
    apiUrl: INSTANCE,
    secret: SECRET
  })
const { CARDS_READ, CARDS_WRITE } = Permission

/** The caller's role. Device tokens here were all issued by an ADMIN. */
const roleIs = (role: Role) =>
  vi
    .mocked(resolveRole)
    .mockImplementation(async pubkey => (pubkey === ISSUER ? Role.ADMIN : role))

const request = (path: string, token: string, init = {}) =>
  createNextRequest(path, {
    headers: { authorization: `Bearer ${token}` },
    ...init
  })

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(prismaMock.card.findMany).mockResolvedValue([card] as never)
  vi.mocked(prismaMock.card.findUnique).mockResolvedValue(card as never)
  vi.mocked(prismaMock.card.update).mockResolvedValue(card as never)
  vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
    ...user,
    remoteWallets: [],
    lightningAddresses: []
  } as never)
  vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
    user
  } as never)
})

describe.each([
  [
    'GET /api/cards',
    (token: string) => listCards(request('/api/cards', token))
  ],
  [
    'GET /api/cards?limit=5',
    (token: string) => listCards(request('/api/cards?limit=5', token))
  ],
  [
    'GET /api/cards/[id]',
    (token: string) =>
      getCard(
        request(`/api/cards/${card.id}`, token),
        createParamsPromise({ id: card.id })
      )
  ]
])('%s', (_name, call) => {
  it.each([
    ['a VIEWER', Role.VIEWER, session],
    [
      "an ADMIN's device token that can only read",
      Role.ADMIN,
      () => device(Role.ADMIN, [CARDS_READ])
    ]
  ])('leaves the code out for %s', async (_who, role, token) => {
    roleIs(role)
    const text = JSON.stringify(await assertResponse(await call(token()), 200))
    expect(text).toContain(card.id)
    expect(text).not.toContain(CODE)
    expect(text).not.toContain('"otc"')
  })

  it.each([
    ['an OPERATOR', Role.OPERATOR, session],
    ['an ADMIN', Role.ADMIN, session],
    [
      'a device token that can write cards',
      Role.VIEWER,
      () => device(Role.VIEWER, [CARDS_READ, CARDS_WRITE])
    ]
  ])('returns the code to %s', async (_who, role, token) => {
    roleIs(role)
    const body: any = await assertResponse(await call(token()), 200)
    expect((body.items ?? [body].flat())[0]).toMatchObject({
      id: card.id,
      otc: CODE
    })
  })
})

describe("the holder's own cards", () => {
  it.each([
    [
      'GET /api/wallet/cards',
      () => listWalletCards(request('/api/wallet/cards', session()))
    ],
    [
      'PATCH /api/wallet/cards/[id]',
      () =>
        updateWalletCard(
          request(`/api/wallet/cards/${card.id}`, session(), {
            method: 'PATCH',
            body: { enabled: true }
          }),
          createParamsPromise({ id: card.id })
        )
    ],
    [
      'GET /api/users/[userId]/cards',
      () =>
        listUserCards(
          request(`/api/users/${user.id}/cards`, session()),
          createParamsPromise({ userId: user.id })
        )
    ]
  ])('%s does not carry the code', async (_name, call) => {
    vi.mocked(resolveRole).mockResolvedValue(Role.USER)
    const text = JSON.stringify(await assertResponse(await call(), 200))
    expect(text).toContain(card.id)
    expect(text).not.toContain(CODE)
  })
})
