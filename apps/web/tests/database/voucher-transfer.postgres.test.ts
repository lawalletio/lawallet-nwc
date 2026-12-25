import { randomBytes, randomUUID } from 'node:crypto'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from 'nostr-tools/pure'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The routes, the transfer journal and Postgres are real. The coupon service
// and the recipient are not: each test decides when they answer.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})
vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { sensitive: {} }
}))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountByPubkey: vi.fn() }))
vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
vi.mock('@/lib/vouchers/deliver', () => ({ deliverVoucher: vi.fn() }))
vi.mock('@/lib/vouchers/status', () => ({
  fetchVoucherStatus: vi.fn(),
  refreshVoucherAtService: vi.fn()
}))

import { prisma } from '@/lib/prisma'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { deliverVoucher } from '@/lib/vouchers/deliver'
import {
  fetchVoucherStatus,
  refreshVoucherAtService
} from '@/lib/vouchers/status'
import { claimTransfer } from '@/lib/vouchers/transfer'
import { TRANSFER_SETTLE_MS } from '@/lib/vouchers/transition'
import { ValidationError } from '@/types/server/errors'
import { POST as callback } from '@/app/api/lud16/[username]/cb/route'
import { POST as sendRoute } from '@/app/api/wallet/vouchers/[id]/send/route'
import { DELETE as removeRoute } from '@/app/api/wallet/vouchers/[id]/route'
import { POST as refreshRoute } from '@/app/api/wallet/vouchers/[id]/refresh/route'

const MINTED = { status: 'MINTED' as const, claimedAt: null, expiresAt: null }
const longAgo = () => new Date(Date.now() - TRANSFER_SETTLE_MS - 1_000)

/** A call that waits: `reached` tells it started, `answer` lets it finish. */
function held<T>() {
  let reach!: () => void
  let answer!: (value: T) => void
  const reached = new Promise<void>(resolve => (reach = resolve))
  const answered = new Promise<T>(resolve => (answer = resolve))
  return {
    reached,
    answer,
    call: () => {
      reach()
      return answered
    }
  }
}

const swapped = () => ({
  nonce: randomBytes(16).toString('base64url'),
  couponId: null,
  expiresAt: null,
  voucher: null,
  name: 'Coffee',
  description: null,
  image: null,
  benefit: null
})

describe.skipIf(!runDatabaseTests)('voucher transfers (real Postgres)', () => {
  const suffix = randomUUID().slice(0, 8)
  const serviceKey = generateSecretKey()
  const servicePubkey = getPublicKey(serviceKey)
  const users = Object.fromEntries(
    ['sender', 'alice', 'bob', 'carol'].map(name => [
      name,
      {
        id: `voucher-${name}-${suffix}`,
        username: `${name}${suffix}`,
        pubkey: randomBytes(32).toString('hex')
      }
    ])
  ) as Record<
    'sender' | 'alice' | 'bob' | 'carol',
    { id: string; username: string; pubkey: string }
  >
  let nonce = ''
  let voucherId = ''

  const signedVoucher = () =>
    JSON.parse(
      JSON.stringify(
        finalizeEvent(
          {
            kind: 20402,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['nonce', nonce],
              ['p', 'c'.repeat(64)],
              ['coupon', '0f1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9'],
              ['phase', 'minted']
            ],
            content: JSON.stringify({ v: 1, nonce })
          },
          serviceKey
        )
      )
    )

  const deliverTo = async (name: 'alice' | 'bob' | 'carol') => {
    const response = await callback(
      createNextRequest('http://localhost:3000/api/lud16/x/cb', {
        method: 'POST',
        body: { action: 'voucher', nonce, voucher: signedVoucher() }
      }) as never,
      createParamsPromise({ username: users[name].username })
    )
    return (await response.json()).status as string
  }

  const send = () =>
    sendRoute(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/x/send', {
        method: 'POST',
        body: { address: 'alice@wallet.example' }
      }),
      createParamsPromise({ id: voucherId })
    )

  const refresh = async () => {
    const response = await refreshRoute(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/x/refresh', {
        method: 'POST'
      }),
      createParamsPromise({ id: voucherId })
    )
    return (await response.json()) as {
      checked: boolean
      voucher: { status: string }
    }
  }

  const remove = () =>
    removeRoute(
      createNextRequest('http://localhost:3000/api/wallet/vouchers/x', {
        method: 'DELETE'
      }),
      createParamsPromise({ id: voucherId })
    )

  const journal = () =>
    prisma.voucherTransfer.findUniqueOrThrow({
      where: { servicePubkey_oldNonce: { servicePubkey, oldNonce: nonce } }
    })
  const sent = () =>
    prisma.voucher.findUniqueOrThrow({ where: { id: voucherId } })
  const received = (name: 'alice' | 'bob' | 'carol') =>
    prisma.voucher.count({ where: { userId: users[name].id } })

  /** An attempt for Alice that never completed. */
  const attemptForAlice = (createdAt: Date) =>
    prisma.voucherTransfer.create({
      data: {
        userId: users.alice.id,
        servicePubkey,
        oldNonce: nonce,
        idempotencyKey: `alice-${nonce}`,
        createdAt
      }
    })

  beforeAll(async () => {
    for (const user of Object.values(users)) {
      await prisma.user.create({
        data: {
          id: user.id,
          pubkey: user.pubkey,
          allowVouchers: true,
          lightningAddresses: {
            create: { username: user.username, isPrimary: true }
          }
        }
      })
    }
  })

  beforeEach(async () => {
    await prisma.voucherTransfer.deleteMany({ where: { servicePubkey } })
    await prisma.voucher.deleteMany({ where: { servicePubkey } })
    nonce = randomBytes(16).toString('base64url')
    // Deposited by the service itself, which also makes it a known service.
    const voucher = await prisma.voucher.create({
      data: {
        userId: users.sender.id,
        nonce,
        name: 'Coffee',
        merchantPubkey: 'c'.repeat(64),
        servicePubkey,
        depositedBy: servicePubkey,
        claimUrl: 'https://cms.test/claim',
        refreshUrl: 'https://cms.test/refresh',
        voucherEvent: signedVoucher()
      }
    })
    voucherId = voucher.id

    vi.mocked(authenticate).mockReset()
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: users.sender.pubkey,
      role: 'USER',
      method: 'jwt'
    } as never)
    vi.mocked(resolveAccountByPubkey).mockReset()
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: users.sender.id
    } as never)
    vi.mocked(deliverVoucher).mockReset()
    vi.mocked(fetchVoucherStatus).mockReset()
    vi.mocked(fetchVoucherStatus).mockResolvedValue(MINTED)
    vi.mocked(refreshVoucherAtService).mockReset()
    vi.mocked(refreshVoucherAtService).mockImplementation(async () => swapped())
  })

  afterAll(async () => {
    await prisma.voucherTransfer.deleteMany({ where: { servicePubkey } })
    await prisma.voucher.deleteMany({ where: { servicePubkey } })
    await prisma.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } }
    })
    await prisma.$disconnect()
  })

  describe('the sender', () => {
    it('keeps a voucher on hold after a delivery with no answer, then gets it back', async () => {
      vi.mocked(deliverVoucher).mockResolvedValue({
        status: 'UNKNOWN',
        reason: 'timeout'
      })

      expect((await send()).status).toBe(503)
      expect((await sent()).status).toBe('TRANSFER_PENDING')

      vi.mocked(fetchVoucherStatus).mockClear()
      expect((await refresh()).checked).toBe(false)
      expect((await send()).status).toBe(409)
      expect(fetchVoucherStatus).not.toHaveBeenCalled()
      expect(deliverVoucher).toHaveBeenCalledOnce()

      await prisma.voucher.update({
        where: { id: voucherId },
        data: { statusCheckedAt: longAgo() }
      })
      expect(await refresh()).toMatchObject({
        checked: true,
        voucher: { status: 'MINTED' }
      })
    })

    it('cannot remove a voucher while it is being sent, and can once it is back', async () => {
      const delivery = held<never>()
      vi.mocked(deliverVoucher).mockImplementation(delivery.call)
      const sending = send()
      await delivery.reached

      expect((await remove()).status).toBe(409)
      expect((await sent()).nonce).toBe(nonce)

      delivery.answer(
        Promise.reject(new ValidationError('No vouchers here')) as never
      )
      expect((await sending).status).toBe(400)
      expect((await remove()).status).toBe(200)
      expect(await prisma.voucher.count({ where: { id: voucherId } })).toBe(0)
    })

    it('gets back at once a voucher that never left, with the coupon service down', async () => {
      vi.mocked(deliverVoucher).mockRejectedValue(
        new ValidationError('Recipient does not accept vouchers')
      )
      vi.mocked(fetchVoucherStatus).mockRejectedValue(new Error('down'))

      expect((await send()).status).toBe(400)
      expect(await sent()).toMatchObject({
        status: 'MINTED',
        statusCheckedAt: null
      })
      expect(fetchVoucherStatus).not.toHaveBeenCalled()
    })

    it('lets one of two concurrent refreshes settle a send', async () => {
      await prisma.voucher.update({
        where: { id: voucherId },
        data: { status: 'TRANSFER_PENDING', statusCheckedAt: longAgo() }
      })
      const first = held<typeof MINTED>()
      const second = held<typeof MINTED>()
      vi.mocked(fetchVoucherStatus)
        .mockImplementationOnce(first.call)
        .mockImplementationOnce(second.call)

      const both = Promise.all([refresh(), refresh()])
      await Promise.all([first.reached, second.reached])
      first.answer(MINTED)
      second.answer(MINTED)

      expect((await both).filter(r => r.checked)).toHaveLength(1)
      expect((await sent()).status).toBe('MINTED')
    })

    it('does not let an answer about an earlier send re-arm the current one', async () => {
      await prisma.voucher.update({
        where: { id: voucherId },
        data: { status: 'TRANSFER_PENDING', statusCheckedAt: longAgo() }
      })
      const slow = held<typeof MINTED>()
      vi.mocked(fetchVoucherStatus).mockImplementationOnce(slow.call)
      const slowRefresh = refresh()
      await slow.reached

      // Meanwhile another refresh re-arms the row and a second send starts.
      expect((await refresh()).voucher.status).toBe('MINTED')
      const delivery = held<{ status: 'ACCEPTED' }>()
      vi.mocked(deliverVoucher).mockImplementationOnce(delivery.call)
      const secondSend = send()
      await delivery.reached

      slow.answer(MINTED)
      expect(await slowRefresh).toMatchObject({
        checked: false,
        voucher: { status: 'TRANSFER_PENDING' }
      })

      delivery.answer({ status: 'ACCEPTED' })
      expect((await secondSend).status).toBe(200)
      expect((await sent()).status).toBe('TRANSFERRED')
    })
  })

  describe('the recipient', () => {
    it('refuses a transfer that another recipient completed', async () => {
      expect(await deliverTo('alice')).toBe('ACCEPTED')
      expect(await deliverTo('alice')).toBe('ACCEPTED')
      expect(await deliverTo('bob')).toBe('ERROR')

      expect(refreshVoucherAtService).toHaveBeenCalledOnce()
      expect(await received('alice')).toBe(1)
      expect(await received('bob')).toBe(0)
      expect((await journal()).userId).toBe(users.alice.id)
    })

    it('swaps once when two recipients get the same voucher at the same time', async () => {
      const swap = held<ReturnType<typeof swapped>>()
      vi.mocked(refreshVoucherAtService).mockImplementation(swap.call)

      const both = Promise.all([deliverTo('alice'), deliverTo('bob')])
      await swap.reached
      swap.answer(swapped())

      expect((await both).sort()).toEqual(['ACCEPTED', 'ERROR'])
      expect(refreshVoucherAtService).toHaveBeenCalledOnce()
    })

    it('does not hand over an attempt that may still land, whatever the service says', async () => {
      await attemptForAlice(new Date())

      expect(await deliverTo('bob')).toBe('ERROR')

      expect(fetchVoucherStatus).not.toHaveBeenCalled()
      expect(refreshVoucherAtService).not.toHaveBeenCalled()
      expect((await journal()).userId).toBe(users.alice.id)
    })

    it.each([
      ['was swapped', { ...MINTED, status: 'TRANSFERRED' as const }],
      ['is in a state this build does not know', { ...MINTED, status: null }]
    ])(
      'does not hand over an old attempt when the service says the voucher %s',
      async (_label, report) => {
        await attemptForAlice(longAgo())
        vi.mocked(fetchVoucherStatus).mockResolvedValue(report)

        expect(await deliverTo('bob')).toBe('ERROR')

        expect(refreshVoucherAtService).not.toHaveBeenCalled()
        expect((await journal()).userId).toBe(users.alice.id)
      }
    )

    it('does not hand over an old attempt when the service cannot be asked', async () => {
      await attemptForAlice(longAgo())
      vi.mocked(fetchVoucherStatus).mockRejectedValue(new Error('unreachable'))

      expect(await deliverTo('bob')).toBe('ERROR')
      expect(refreshVoucherAtService).not.toHaveBeenCalled()
      expect((await journal()).userId).toBe(users.alice.id)
    })

    it('hands an old attempt to only one of two recipients, under a key of their own', async () => {
      await attemptForAlice(longAgo())
      const first = held<typeof MINTED>()
      const second = held<typeof MINTED>()
      vi.mocked(fetchVoucherStatus)
        .mockImplementationOnce(first.call)
        .mockImplementationOnce(second.call)

      const both = Promise.all([deliverTo('bob'), deliverTo('carol')])
      await Promise.all([first.reached, second.reached])
      first.answer(MINTED)
      second.answer(MINTED)

      const answers = await both
      expect([...answers].sort()).toEqual(['ACCEPTED', 'ERROR'])
      const winner = answers[0] === 'ACCEPTED' ? 'bob' : 'carol'
      const row = await journal()
      expect(row).toMatchObject({
        userId: users[winner].id,
        completedAt: expect.any(Date)
      })
      expect(row.idempotencyKey).not.toBe(`alice-${nonce}`)
      expect(vi.mocked(refreshVoucherAtService).mock.calls).toEqual([
        [expect.objectContaining({ idempotencyKey: row.idempotencyKey })]
      ])
      expect(await received(winner)).toBe(1)
      expect(await received('alice')).toBe(0)
    })

    it('does not take the row from a recipient who retried after the service was asked', async () => {
      await attemptForAlice(longAgo())
      const preview = held<typeof MINTED>()
      vi.mocked(fetchVoucherStatus).mockImplementationOnce(preview.call)
      const bob = deliverTo('bob')
      await preview.reached

      // Alice's swap leaves while Bob waits for an answer that is now stale.
      const swap = held<ReturnType<typeof swapped>>()
      vi.mocked(refreshVoucherAtService).mockImplementationOnce(swap.call)
      const alice = deliverTo('alice')
      await swap.reached
      preview.answer(MINTED)

      expect(await bob).toBe('ERROR')
      expect((await journal()).userId).toBe(users.alice.id)

      swap.answer(swapped())
      expect(await alice).toBe('ACCEPTED')
      expect(vi.mocked(refreshVoucherAtService).mock.calls).toEqual([
        [expect.objectContaining({ idempotencyKey: `alice-${nonce}` })]
      ])
      expect(await received('alice')).toBe(1)
      expect(await received('bob')).toBe(0)
    })

    it('does not take over an old attempt that completed after the service was asked', async () => {
      const attempt = await attemptForAlice(longAgo())
      const preview = held<typeof MINTED>()
      vi.mocked(fetchVoucherStatus).mockImplementationOnce(preview.call)
      const bob = deliverTo('bob')
      await preview.reached

      // Alice's swap was slower than the wait: completing it does not move the
      // stamp of her attempt.
      await prisma.voucherTransfer.update({
        where: { id: attempt.id },
        data: { completedAt: new Date() }
      })
      preview.answer(MINTED)

      expect(await bob).toBe('ERROR')
      expect(refreshVoucherAtService).not.toHaveBeenCalled()
      expect(await journal()).toMatchObject({
        userId: users.alice.id,
        idempotencyKey: `alice-${nonce}`
      })
    })

    it('does not retry an attempt that completed after the row was read', async () => {
      const before = await attemptForAlice(longAgo())
      expect(await deliverTo('alice')).toBe('ACCEPTED')
      const complete = await journal()

      expect(
        await claimTransfer({
          existing: before,
          userId: users.alice.id,
          servicePubkey,
          oldNonce: nonce,
          claimUrl: 'https://cms.test/claim'
        })
      ).toBeNull()
      expect(await journal()).toEqual(complete)
    })

    it('does not swap for the first recipient once the row changed hands', async () => {
      const before = await attemptForAlice(longAgo())
      const swap = held<ReturnType<typeof swapped>>()
      vi.mocked(refreshVoucherAtService).mockImplementationOnce(swap.call)
      const bob = deliverTo('bob')
      await swap.reached

      expect(await deliverTo('alice')).toBe('ERROR')
      // Even if her request read the row before the change.
      expect(
        await claimTransfer({
          existing: before,
          userId: users.alice.id,
          servicePubkey,
          oldNonce: nonce,
          claimUrl: 'https://cms.test/claim'
        })
      ).toBeNull()
      expect(refreshVoucherAtService).toHaveBeenCalledOnce()

      swap.answer(swapped())
      expect(await bob).toBe('ACCEPTED')
      expect((await journal()).userId).toBe(users.bob.id)
    })
  })
})
