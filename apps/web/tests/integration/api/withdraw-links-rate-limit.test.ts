import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

// The real limiter behind the real routes: every link is unknown (404 or an
// LNURL error), which is enough to see who gets a 429.
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 },
    rateLimit: {
      enabled: true,
      windowMs: 60_000,
      maxRequests: 60,
      maxRequestsAuth: 300,
      trustedProxyHops: 1,
      upstash: {}
    }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn,
  getCurrentReqId: () => undefined
}))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

import {
  GET as Preview,
  POST as Claim
} from '@/app/api/withdraw-links/claim/[token]/route'
import { GET as Callback } from '@/app/api/withdraw-links/lnurl/cb/route'
import { GET as Lnurl } from '@/app/api/withdraw-links/lnurl/[token]/route'
import { generateToken, hashToken } from '@/lib/withdraw-links/token'

// Umbrel's gateway replaces x-forwarded-for with its own peer, so everyone
// behind one tunnel has this address. A new one per test: the store is shared.
let ip = ''
let nextIp = 1

const from = () => ({ headers: { 'x-forwarded-for': ip } })

const preview = (token: string) =>
  Preview(
    createNextRequest(`/api/withdraw-links/claim/${token}`, from()),
    createParamsPromise({ token })
  )
const lnurl = (token: string) =>
  Lnurl(
    createNextRequest(`/api/withdraw-links/lnurl/${token}`, from()),
    createParamsPromise({ token })
  )
const claim = (token: string) =>
  Claim(
    createNextRequest(`/api/withdraw-links/claim/${token}`, {
      ...from(),
      method: 'POST',
      body: { method: 'invoice', invoice: 'lnbc1' }
    }),
    createParamsPromise({ token })
  )
const callback = (token: string) =>
  Callback(
    createNextRequest('/api/withdraw-links/lnurl/cb', {
      ...from(),
      searchParams: { k1: token, pr: 'lnbc1' }
    })
  )

/** How many of `count` calls, one after another, were refused. */
async function refused(count: number, call: (i: number) => Promise<Response>) {
  let n = 0
  for (let i = 0; i < count; i++) if ((await call(i)).status === 429) n++
  return n
}

beforeEach(() => {
  resetPrismaMock()
  ip = `203.0.113.${nextIp++}`
})

describe('withdraw-link rate limits behind one shared address', () => {
  it('lets 20 open claim pages poll for a minute, and a wallet scan too', async () => {
    const tokens = Array.from({ length: 20 }, generateToken)
    // POLL_MS is 3 s: 20 reads per page and minute.
    expect(await refused(20 * 20, i => preview(tokens[i % 20]))).toBe(0)
    expect((await lnurl(tokens[0])).status).toBe(200)
  })

  it('lets that many people watch the same link', async () => {
    const token = generateToken()
    expect(await refused(20 * 20, () => preview(token))).toBe(0)
  })

  it('still caps reads per address', async () => {
    expect(await refused(601, () => preview(generateToken()))).toBe(1)
  })

  it('lets 30 people claim their own link in the same minute', async () => {
    expect(await refused(15, () => claim(generateToken()))).toBe(0)
    expect(await refused(15, () => callback(generateToken()))).toBe(0)
  })

  it('caps attempts on one link at 10, page and wallet together', async () => {
    const token = generateToken()
    expect(await refused(5, () => claim(token))).toBe(0)
    expect(await refused(6, () => callback(token))).toBe(1)
    expect((await claim(generateToken())).status).toBe(404)
  })

  it('claims the link it limited when k1 is repeated', async () => {
    const token = generateToken()
    const looksUp = (k1: string) =>
      vi
        .mocked(prismaMock.withdrawLink.findUnique)
        .mock.calls.some(([args]) => args?.where?.tokenHash === hashToken(k1))
    const decoy = generateToken()
    const url = `/api/withdraw-links/lnurl/cb?k1=${decoy}&k1=${token}&pr=lnbc1`
    expect((await Callback(createNextRequest(url, from()))).status).toBe(200)
    // The decoy spent an attempt, so the decoy is what gets looked up.
    expect(looksUp(decoy)).toBe(true)
    expect(looksUp(token)).toBe(false)
    expect(await refused(10, () => callback(decoy))).toBe(1)
  })

  it('does not let made-up tokens escape the per-address cap on claims', async () => {
    expect(await refused(30, () => claim(generateToken()))).toBe(0)
    expect(await refused(31, () => callback(generateToken()))).toBe(1)
  })
})
