// @vitest-environment node
import { createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// Rate limiting is off on purpose: the budget has to hold without it.
vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    nwcVault: { secret: 'v'.repeat(40), enabled: true },
    rateLimit: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(),
  authenticateWithPermission: vi.fn()
}))
vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))

import { POST } from '@/app/api/wallet/convert/fixedfloat/[method]/route'
import { POST as TEST_CONNECTION } from '@/app/api/integrations/[id]/test/route'
import { GET as GET_INTEGRATIONS } from '@/app/api/integrations/route'
import { GET as GET_SETTINGS } from '@/app/api/settings/route'
import { logActivity } from '@/lib/activity-log'
import {
  authenticate,
  authenticateWithPermission
} from '@/lib/auth/unified-auth'
import { sealSecret } from '@/lib/integrations/server'
import { logger } from '@/lib/logger'
import { invalidateHotSettingsCache } from '@/lib/settings'
import { AuthenticationError } from '@/types/server/errors'

const KEY = 'ff-key-value'
const SECRET = 'ff-secret-value'
const INVOICE = 'lnbc1000n1pexampleinvoice'
const TOKEN = 'AbCdEf0123456789orderToken'

const price = {
  type: 'fixed',
  fromCcy: 'BTC',
  toCcy: 'USDTTRC',
  direction: 'from',
  amount: 0.0123
}
const create = { ...price, toCcy: 'BTCLN', toAddress: INVOICE }
const order = { id: 'ABC123', token: TOKEN }
const refund = { ...order, choice: 'REFUND', address: 'TRefundAddress1' }

// Spacing and `1.10` would not survive being parsed and written again.
const ANSWER = '{"code":0, "msg":"","data":{"rate":1.10}}'

let sent: { url: string; body: string; headers: Headers }[] = []
let minute = 0

const call = (method: string, body: unknown) =>
  POST(
    createNextRequest(
      `http://localhost:3000/api/wallet/convert/fixedfloat/${method}`,
      { method: 'POST', body }
    ),
    createParamsPromise({ method })
  )

const store = (settings: Record<string, string>) => {
  invalidateHotSettingsCache()
  vi.mocked(prismaMock.settings.findMany).mockResolvedValue(
    Object.entries(settings).map(([name, value]) => ({ name, value })) as never
  )
}
const configured = (enabled = 'true') => ({
  fixedfloat_enabled: enabled,
  fixedfloat_api_key: sealSecret('fixedfloat_api_key', KEY),
  fixedfloat_api_secret: sealSecret('fixedfloat_api_secret', SECRET)
})

beforeEach(() => {
  // The budget lives in the module, so each test starts in windows of its own.
  vi.useFakeTimers({
    toFake: ['Date'],
    now: Date.UTC(2030, 0, 1) + ++minute * 600_000
  })
  resetPrismaMock()
  vi.clearAllMocks()
  sent = []
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  } as never)
  store(configured())
  server.use(
    http.post('https://ff.io/api/v2/:method', async ({ request }) => {
      sent.push({
        url: request.url,
        body: await request.text(),
        headers: request.headers
      })
      return new HttpResponse(ANSWER)
    })
  )
})
afterEach(() => vi.useRealTimers())

describe('POST /api/wallet/convert/fixedfloat/[method]', () => {
  it.each([
    ['price', price],
    ['create', create],
    ['order', order],
    ['emergency', refund],
    ['emergency', { ...order, choice: 'EXCHANGE' }]
  ])(
    'signs the exact bytes of a %s call and returns the answer untouched',
    async (method, body) => {
      const res = await call(method, body)

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(await res.text()).toBe(ANSWER)
      expect(sent).toHaveLength(1)
      expect(sent[0].url).toBe(`https://ff.io/api/v2/${method}`)
      expect(JSON.parse(sent[0].body)).toEqual(body)
      expect(sent[0].headers.get('x-api-key')).toBe(KEY)
      expect(sent[0].headers.get('x-api-sign')).toBe(
        createHmac('sha256', SECRET).update(sent[0].body).digest('hex')
      )
      expect(sent[0].headers.get('content-type')).toBe(
        'application/json; charset=UTF-8'
      )
    }
  )

  it.each(['ccies', 'setEmail', 'qr', 'PRICE', 'constructor', '__proto__'])(
    'answers 404 for the method %s',
    async method => {
      expect((await call(method, price)).status).toBe(404)
      expect(sent).toHaveLength(0)
    }
  )

  it.each([
    ['a floating rate', 'price', { ...price, type: 'float' }],
    ['another coin', 'price', { ...price, toCcy: 'ETH' }],
    ['another direction', 'price', { ...price, direction: 'both' }],
    ['an amount in text', 'price', { ...price, amount: '0.0123' }],
    ['no amount to speak of', 'price', { ...price, amount: 0 }],
    ['an affiliate code', 'create', { ...create, refcode: 'x' }],
    ['no address', 'create', price],
    ['a memo on the address', 'create', { ...create, toAddress: 'Tabc:1' }],
    ['no token', 'order', { id: 'ABC123' }],
    ['another choice', 'emergency', { ...order, choice: 'KEEP' }],
    ['a refund to nowhere', 'emergency', { ...order, choice: 'REFUND' }]
  ])('refuses a body with %s', async (_label, method, body) => {
    expect((await call(method, body)).status).toBe(400)
    expect(sent).toHaveLength(0)
  })

  it.each([
    ['disabled', () => configured('false')],
    [
      'without its secret',
      () => ({ ...configured(), fixedfloat_api_secret: '' })
    ],
    ['never set up', () => ({})]
  ])('answers 404 while the integration is %s', async (_label, settings) => {
    store(settings())

    expect((await call('price', price)).status).toBe(404)
    expect(sent).toHaveLength(0)
  })

  it('answers 401 to a caller who is not signed in', async () => {
    vi.mocked(authenticate).mockRejectedValue(new AuthenticationError())

    expect((await call('price', price)).status).toBe(401)
    expect(sent).toHaveLength(0)
  })

  it('turns an oversized body away before authenticating', async () => {
    const res = await call('create', { ...create, toAddress: 'a'.repeat(2e6) })
    expect(res.status).toBe(413)
    expect(authenticate).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('passes a refusal on as a good answer, whatever its HTTP status', async () => {
    const refusal = '{"code":501,"msg":"Out of limits","data":null}'
    server.use(
      http.post(
        'https://ff.io/api/v2/price',
        () => new HttpResponse(refusal, { status: 401 })
      )
    )

    const res = await call('price', price)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(refusal)
  })

  it.each([
    ['a web page', () => new HttpResponse('<html>blocked</html>')],
    ['JSON of another shape', () => HttpResponse.json({ error: 'x' })],
    ['a dead connection', () => HttpResponse.error()],
    [
      'a redirect',
      () =>
        new HttpResponse(null, {
          status: 307,
          headers: { Location: 'https://elsewhere.test/' }
        })
    ]
  ])('answers 503 when FixedFloat gives %s', async (_label, answer) => {
    server.use(http.post('https://ff.io/api/v2/price', answer))

    expect((await call('price', price)).status).toBe(503)
  })

  it('stays under 250 weight units in any minute, with the general limiter off', async () => {
    const start = Date.now()
    const log: { at: number; weight: number }[] = []
    for (let s = 0; s < 180; s++) {
      vi.setSystemTime(start + s * 1000)
      for (const [method, body, weight] of [
        ['create', create, 50],
        ['price', price, 1],
        ['order', order, 1]
      ] as const) {
        const res = await call(method, body)
        if (res.status === 200) log.push({ at: s, weight })
        else expect(res.status).toBe(429)
      }
    }

    for (let s = 0; s < 180; s++) {
      const used = log
        .filter(c => c.at >= s && c.at < s + 60)
        .reduce((sum, c) => sum + c.weight, 0)
      expect(used).toBeLessThanOrEqual(250)
    }
    expect(log.filter(c => c.weight === 50)).toHaveLength(6)
  })

  it('logs no body, answer or credential, whatever goes wrong', async () => {
    await call('create', create)
    await call('create', { ...create, amount: 0.777, toAddress: `${INVOICE}!` })
    await call('emergency', { ...refund, choice: 'KEEP' })
    server.use(
      http.post(
        'https://ff.io/api/v2/order',
        () => new HttpResponse(`not json ${TOKEN}`)
      )
    )
    await call('order', order)

    const logged = JSON.stringify(
      [
        ...Object.values(logger).flatMap(spy => vi.mocked(spy).mock.calls),
        ...vi.mocked(logActivity.fireAndForget).mock.calls
      ],
      (_k, v) =>
        v instanceof Error
          ? { ...v, message: v.message, stack: v.stack, cause: v.cause }
          : v
    )
    expect(logged).toContain('FixedFloat did not answer')
    for (const secret of [
      KEY,
      SECRET,
      INVOICE,
      TOKEN,
      refund.address,
      '0.777',
      '0.0123'
    ]) {
      expect(logged).not.toContain(secret)
    }
  })
})

describe('the FixedFloat credentials', () => {
  const settings = () =>
    GET_SETTINGS(createNextRequest('http://localhost:3000/api/settings'))

  it('show the public only that swaps are available', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthenticationError()
    )

    const on = await (await settings()).text()
    expect(JSON.parse(on).integration_fixedfloat).toBe('true')
    expect(on).not.toContain('fixedfloat_api')

    for (const off of [
      configured('false'),
      { ...configured(), fixedfloat_api_key: '' }
    ]) {
      store(off)
      expect(await (await settings()).json()).not.toHaveProperty(
        'integration_fixedfloat'
      )
    }
  })

  it('are never returned to an admin, sealed or not', async () => {
    vi.mocked(authenticateWithPermission).mockResolvedValue({} as never)
    const stored = {
      fixedfloat_enabled: 'true',
      fixedfloat_api_key: KEY,
      fixedfloat_api_secret: SECRET
    }

    for (const s of [stored, configured()]) {
      store(s)
      const bodies = [
        await (await settings()).text(),
        await (
          await GET_INTEGRATIONS(
            createNextRequest('http://localhost:3000/api/integrations')
          )
        ).text()
      ]
      for (const body of bodies) {
        expect(body).toContain('fixedfloat')
        expect(body).not.toContain(s.fixedfloat_api_key)
        expect(body).not.toContain(s.fixedfloat_api_secret)
      }
    }
  })

  it('are checked by asking for a price', async () => {
    vi.mocked(authenticateWithPermission).mockResolvedValue({} as never)
    const test = async () =>
      (
        await TEST_CONNECTION(
          createNextRequest(
            'http://localhost:3000/api/integrations/fixedfloat/test',
            { method: 'POST' }
          ),
          createParamsPromise({ id: 'fixedfloat' })
        )
      ).json()

    expect(await test()).toEqual({ ok: true, detail: 'Connected' })
    expect(sent.map(s => s.url)).toEqual(['https://ff.io/api/v2/price'])

    server.use(
      http.post('https://ff.io/api/v2/price', () =>
        HttpResponse.json({ code: 401, msg: 'Invalid API key', data: null })
      )
    )
    expect(await test()).toEqual({
      ok: false,
      detail: 'FixedFloat: Invalid API key'
    })
  })
})
