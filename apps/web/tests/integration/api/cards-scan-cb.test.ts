import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  createCardFixture,
  createNtag424Fixture
} from '@/tests/helpers/fixtures'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

/**
 * The card tap callback with the real SUN verification: taps are signed with
 * the card's own keys, so what reaches an action is a counter the route
 * decoded itself. The payment action has its own files
 * (tests/unit/app/card-payment-action*.test.ts) and is replaced here.
 */

const mocks = vi.hoisted(() => ({
  pay: vi.fn(),
  loadTapCard: vi.fn(),
  claimCardTap: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { cardScan: {} }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {},
  logActivity: { fireAndForget: vi.fn() }
}))

vi.mock('@/app/api/cards/[id]/scan/cb/actions/pay', () => ({
  default: mocks.pay
}))

vi.mock('@/lib/card-payments/tap-card', () => ({
  loadTapCard: mocks.loadTapCard
}))

vi.mock('@/lib/card-payments/attempts', () => ({
  claimCardTap: mocks.claimCardTap
}))

vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'https://wallet.example')
}))

import { GET } from '@/app/api/cards/[id]/scan/cb/route'
import newOTC from '@/app/api/cards/[id]/scan/cb/actions/new-otc'
import { signNtag424Tap } from '@/lib/ntag424'

const ntag424 = createNtag424Fixture({ ctr: 41 })
const card = {
  ...createCardFixture({ ntag424Cid: ntag424.cid }),
  ntag424,
  remoteWallet: null,
  user: null
}

/** A tap of `card` at counter `ctr`, signed with `keys` (the card's own by default). */
async function tapCard(
  options: {
    ctr?: number
    action?: string
    keys?: Partial<typeof ntag424>
  } = {}
) {
  const { p, c } = await signNtag424Tap(
    { ...ntag424, ...options.keys },
    options.ctr ?? 42
  )
  const req = createNextRequest(`/api/cards/${card.id}/scan/cb`, {
    searchParams: { p, c, pr: 'lnbc1invoice' },
    headers: options.action ? { LAWALLET_ACTION: options.action } : {}
  })
  return GET(req, createParamsPromise({ id: card.id }))
}

/** The refusal as a card terminal reads it: `{ status: 'ERROR', reason }`. */
async function refusal(res: Response): Promise<string | undefined> {
  const body = (await res.json()) as { status?: string; reason?: string }
  expect(body.status).toBe('ERROR')
  return body.reason
}

/** The refusal in our own API envelope, for the actions only LaWallet calls. */
async function apiRefusal(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: { message?: string } }).error?.message
}

beforeEach(() => {
  resetPrismaMock()
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.loadTapCard.mockResolvedValue(card)
  mocks.claimCardTap.mockResolvedValue(true)
  mocks.pay.mockResolvedValue(Response.json({ status: 'OK' }))
})

describe('GET /api/cards/[id]/scan/cb', () => {
  it('gives the payment action the counter decoded from a genuine tap', async () => {
    const res = await tapCard({ ctr: 42 })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'OK' })
    expect(mocks.pay).toHaveBeenCalledTimes(1)
    expect(mocks.pay.mock.calls[0][1]).toBe(card)
    expect(mocks.pay.mock.calls[0][2]).toBe(42)
  })

  it('refuses a tap whose signature was made with another key and pays nothing', async () => {
    const res = await tapCard({ keys: { k2: 'f'.repeat(32) } })

    expect(res.status).toBe(400)
    expect(await refusal(res)).toBe('Malformed c: SDMMAC mismatch')
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(mocks.pay).not.toHaveBeenCalled()
    expect(mocks.claimCardTap).not.toHaveBeenCalled()
  })

  it('refuses a tap that belongs to a different card', async () => {
    const res = await tapCard({ keys: { cid: 'ab'.repeat(7) } })

    expect(res.status).toBe(400)
    expect(await refusal(res)).toBe('No suitable card found')
    expect(mocks.pay).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'blocked',
      state: { blockedAt: new Date('2026-01-02T00:00:00Z') },
      reason: 'Card is blocked'
    },
    {
      name: 'disabled',
      state: { disabledAt: new Date('2026-01-02T00:00:00Z') },
      reason: 'Card is disabled'
    },
    {
      name: 'unpaired',
      state: { ntag424: null, ntag424Cid: null },
      reason: 'Card is not paired'
    }
  ])(
    'refuses a genuine tap of a $name card without running any action',
    async ({ state, reason }) => {
      mocks.loadTapCard.mockResolvedValue({ ...card, ...state })

      const res = await tapCard()

      expect(res.status).toBe(400)
      expect(await refusal(res)).toBe(reason)
      expect(mocks.pay).not.toHaveBeenCalled()
      expect(mocks.claimCardTap).not.toHaveBeenCalled()
    }
  )

  it('refuses an unknown LAWALLET_ACTION before reading the card', async () => {
    const res = await tapCard({ action: 'drain' })

    expect(res.status).toBe(400)
    expect(await apiRefusal(res)).toBe('Unsupported card action')
    expect(mocks.loadTapCard).not.toHaveBeenCalled()
    expect(mocks.pay).not.toHaveBeenCalled()
  })
})

describe('new-otc action', () => {
  it('stores the OTC it returns and links to the instance activation page', async () => {
    const res = await tapCard({ ctr: 42, action: 'new-otc' })
    const body = (await res.json()) as { otc: string; url: string }

    expect(res.status).toBe(200)
    expect(body.otc).toMatch(/^[a-f0-9]{32}$/)
    expect(body.url).toBe(`https://wallet.example/wallet/activate/${body.otc}/`)
    expect(prismaMock.card.update).toHaveBeenCalledTimes(1)
    expect(vi.mocked(prismaMock.card.update).mock.calls[0][0]).toMatchObject({
      where: { id: card.id },
      data: { otc: body.otc }
    })
    // The tap is spent on this action, not on a payment.
    expect(mocks.claimCardTap).toHaveBeenCalledWith(card.id, ntag424.cid, 42)
    expect(mocks.pay).not.toHaveBeenCalled()
  })

  it('refuses a replayed tap and leaves the stored OTC untouched', async () => {
    // Same counter presented twice: the atomic claim finds it already used.
    mocks.claimCardTap.mockResolvedValue(false)

    const res = await tapCard({ ctr: 42, action: 'new-otc' })

    expect(res.status).toBe(400)
    expect(await apiRefusal(res)).toBe('Card tap has already been used')
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })

  it('refuses a card without an NTAG424 before spending the tap', async () => {
    await expect(
      newOTC(
        createNextRequest(`/api/cards/${card.id}/scan/cb`),
        { id: card.id, ntag424Cid: null },
        42
      )
    ).rejects.toThrow('Card is not paired')

    expect(mocks.claimCardTap).not.toHaveBeenCalled()
    expect(prismaMock.card.update).not.toHaveBeenCalled()
  })
})
