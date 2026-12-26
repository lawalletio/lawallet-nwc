import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The wallet is the only thing faked: it holds nothing, and tells what became
// of a payment through each of the lookups the payments use.
const wallet = vi.hoisted(() => ({
  card: vi.fn(),
  link: vi.fn(),
  mcp: vi.fn(),
  pay: vi.fn()
}))
vi.mock('@/lib/wallet/drivers', async importActual => ({
  ...(await importActual<object>()),
  lookupDirectNwcPayment: (_: string, hash: string) => wallet.card(hash),
  reconcileDirectNwcPayment: (_: string, hash: string) => wallet.mcp(hash),
  driverForWallet: () => ({
    driver: {
      getBalance: async () => ({ balanceSats: 0 }),
      lookupPayment: (_: unknown, { paymentHash }: { paymentHash: string }) =>
        wallet.link(paymentHash),
      payInvoice: wallet.pay
    },
    config: { connectionString: 'nostr+walletconnect://x' }
  })
}))
const authenticate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<object>()),
  authenticate
}))

// Bound to the guarded URL, so nothing here can write anywhere but a
// disposable `_test` / `_e2e` database, whatever DATABASE_URL points at.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})

import { DELETE, PATCH } from '@/app/api/remote-wallets/[id]/route'
import { MCP_CALL_HEADER } from '@/lib/mcp/types'
import { prisma } from '@/lib/prisma'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

describe.skipIf(!runDatabaseTests)(
  'removing a wallet whose payments never got a result (real Postgres)',
  () => {
    const userIds: string[] = []
    let id = ''
    let counter = 0

    /** Asks for the removal, confirming `unresolved` payments if given. */
    async function remove(
      unresolved?: number,
      { how = 'delete', headers = {} }: { how?: string; headers?: object } = {}
    ) {
      const init = {
        headers: {
          ...(unresolved !== undefined && {
            'x-confirm-unresolved': String(unresolved)
          }),
          ...headers
        }
      }
      const params = createParamsPromise({ id })
      const path = `/api/remote-wallets/${id}`
      const res =
        how === 'revoke'
          ? await PATCH(
              createNextRequest(path, {
                ...init,
                method: 'PATCH',
                body: { status: 'REVOKED' }
              }),
              params
            )
          : await DELETE(
              createNextRequest(path, {
                ...init,
                method: 'DELETE',
                searchParams:
                  how === 'permanent' ? { permanent: 'true' } : undefined
              }),
              params
            )
      return {
        status: res.status,
        details: res.ok ? undefined : (await res.json()).error.details
      }
    }

    let paid = signedInvoice({ ageSeconds: 7200 })

    /** One payment of each kind, made `at`, that has no final result. */
    const OPEN = {
      card: async (at: Date, bolt11 = paid.bolt11) => {
        const row = await prisma.cardPaymentAttempt.create({
          data: {
            requestId: randomUUID(),
            cardId: id,
            counter: ++counter,
            walletId: id,
            paymentHash: paid.paymentHash,
            bolt11,
            amountMsats: BigInt(1000),
            transport: 'DIRECT',
            status: 'UNKNOWN',
            createdAt: at
          }
        })
        return () =>
          prisma.cardPaymentAttempt.findUniqueOrThrow({
            where: { id: row.id },
            omit: { updatedAt: true }
          })
      },
      link: async (claimedAt: Date | null, data: object = {}) => {
        const row = await prisma.withdrawLink.create({
          data: {
            userId: id,
            walletId: id,
            amountSats: 1,
            expiresAt: new Date(),
            tokenHash: randomUUID(),
            tokenEnc: 'x',
            status: 'PENDING',
            paymentHash: paid.paymentHash,
            bolt11: paid.bolt11,
            claimedAt,
            // Long before anybody claimed it.
            createdAt: daysAgo(400),
            ...data
          }
        })
        return () =>
          prisma.withdrawLink.findUniqueOrThrow({
            where: { id: row.id },
            // The mark of the last lookup is no part of the payment.
            omit: { nextReconcileAt: true, updatedAt: true }
          })
      },
      mcp: async (at: Date, paymentHash = paid.paymentHash) => {
        const row = await prisma.mcpPayment.create({
          data: {
            grantId: id,
            userId: id,
            walletId: id,
            paymentHash,
            bolt11: 'lnbc1',
            amountSats: 1,
            status: 'UNKNOWN',
            createdAt: at
          }
        })
        return () =>
          prisma.mcpPayment.findUniqueOrThrow({ where: { id: row.id } })
      },
      // Money the wallet received and never got to send.
      receipt: (at: Date) => createReceipt(at, 'BLOCKED', []),
      // The leftover of a finished forward, with an attempt that never ended.
      forward: (at: Date) => createReceipt(at, 'COMPLETED', [at])
    }
    const KINDS = Object.keys(OPEN) as Array<keyof typeof OPEN>

    async function createReceipt(
      at: Date,
      status: 'BLOCKED' | 'COMPLETED',
      attempts: Date[],
      // Another part of the same money, whose last try was turned down.
      rejected = false
    ) {
      const row = await prisma.remoteWalletForwardReceipt.create({
        data: {
          actionId: id,
          revisionId: id,
          walletId: id,
          userId: id,
          eventKey: randomUUID(),
          sourcePaymentHash: randomUUID(),
          grossAmountMsats: BigInt(1000),
          retainedFeeMsats: BigInt(0),
          targetAmountMsats: BigInt(1000),
          configRevision: 1,
          sourceSettledAt: at,
          status,
          createdAt: at,
          legs: {
            create: [
              {
                position: 0,
                destination: 'a@example.com',
                allocationBps: 10000,
                requestedAmountMsats: BigInt(1000),
                status: attempts.length > 0 ? 'UNKNOWN' : 'READY',
                attempts: {
                  create: attempts.map((createdAt, i) => ({
                    attemptNo: i + 1,
                    bolt11: 'lnbc1',
                    paymentHash: randomUUID(),
                    amountMsats: BigInt(1000),
                    expiresAt: createdAt,
                    requestId: randomUUID(),
                    status: 'UNKNOWN' as const,
                    createdAt
                  }))
                }
              },
              ...(rejected || status === 'COMPLETED'
                ? [
                    {
                      position: 1,
                      destination: 'b@example.com',
                      allocationBps: 1,
                      requestedAmountMsats: BigInt(1000),
                      // The leftover a finished forward keeps for the next one.
                      residual: !rejected,
                      status: rejected
                        ? ('REJECTED' as const)
                        : ('READY' as const)
                    }
                  ]
                : [])
            ]
          }
        }
      })
      return () =>
        prisma.remoteWalletForwardReceipt.findUniqueOrThrow({
          where: { id: row.id },
          include: { legs: { include: { attempts: true } } }
        })
    }

    const status = async () =>
      (await prisma.remoteWallet.findUniqueOrThrow({ where: { id } })).status

    beforeEach(async () => {
      wallet.card.mockReset().mockResolvedValue(null)
      wallet.link.mockReset().mockResolvedValue({ state: 'pending' })
      wallet.mcp.mockReset().mockResolvedValue(null)
      wallet.pay.mockReset()
      paid = signedInvoice({ ageSeconds: 7200 })
      id = randomUUID()
      userIds.push(id)
      const pubkey = (randomUUID() + randomUUID()).replaceAll('-', '')
      authenticate.mockResolvedValue({ pubkey, role: 'USER', method: 'jwt' })
      await prisma.user.create({ data: { id, pubkey } })
      await prisma.remoteWallet.create({
        data: { id, userId: id, name: 'Old', type: 'NWC', config: {} }
      })
      await prisma.cardDesign.create({
        data: { id, imageUrl: '/x.png', description: 'x', userId: id }
      })
      await prisma.card.create({ data: { id, userId: id, designId: id } })
      await prisma.oAuthClient.create({
        data: { id, name: 'x', redirectUris: [] }
      })
      await prisma.oAuthGrant.create({
        data: { id, clientId: id, userId: id, resource: 'x' }
      })
      await prisma.remoteWalletReceiveAction.create({
        data: { id, remoteWalletId: id }
      })
      await prisma.remoteWalletReceiveActionRevision.create({
        data: { id, actionId: id, revision: 1 }
      })
    })

    afterAll(async () => {
      if (!runDatabaseTests) return
      await prisma.card.deleteMany({ where: { id: { in: userIds } } })
      await prisma.remoteWalletForwardReceipt.deleteMany({
        where: { userId: { in: userIds } }
      })
      await prisma.user.deleteMany({ where: { id: { in: userIds } } })
      await prisma.cardDesign.deleteMany({ where: { id: { in: userIds } } })
      await prisma.oAuthClient.deleteMany({ where: { id: { in: userIds } } })
      await prisma.$disconnect()
    })

    it.each(KINDS)(
      'one over 30 days old (%s) only needs to be confirmed, and stays as it is',
      async kind => {
        const read = await OPEN[kind](daysAgo(31))
        const before = await read()

        expect(await remove()).toEqual({
          status: 409,
          details: {
            reason: 'UNRESOLVED_PAYMENTS',
            unresolved: 1,
            unknownResult: kind === 'receipt' ? 0 : 1,
            notForwarded: kind === 'receipt' ? 1 : 0,
            cards: kind === 'card' ? 1 : 0
          }
        })
        expect(await status()).toBe('ACTIVE')

        expect((await remove(1)).status).toBe(204)
        expect(await status()).toBe('REVOKED')
        expect(await read()).toEqual(before)
        expect(wallet.pay).not.toHaveBeenCalled()
      }
    )

    it.each(KINDS)('a newer one (%s) cannot be confirmed away', async kind => {
      await OPEN[kind](daysAgo(29))

      const { status: code, details } = await remove(1)

      expect(code).toBe(409)
      expect(details.reason).toMatch(/^(OPEN_PAYMENT|UNFINISHED_FORWARD)$/)
      expect(await status()).toBe('ACTIVE')
    })

    it('nor can a claim of unknown age', async () => {
      await OPEN.link(null)
      expect((await remove(1)).details.reason).toBe('OPEN_PAYMENT')
    })

    it('nor can a recent attempt of an old forward', async () => {
      await createReceipt(daysAgo(60), 'BLOCKED', [daysAgo(60), daysAgo(1)])
      expect((await remove(1)).details.reason).toBe('OPEN_PAYMENT')
    })

    it('asks for all of them at once, and for the exact count', async () => {
      for (const kind of KINDS) await OPEN[kind](daysAgo(31))
      // Still one: a forward counts once, however many attempts it took.
      await createReceipt(daysAgo(60), 'BLOCKED', [daysAgo(60), daysAgo(50)])

      for (const wrong of [5, 7]) {
        expect((await remove(wrong)).details.unresolved).toBe(6)
      }
      expect(await status()).toBe('ACTIVE')
      expect((await remove(6)).status).toBe(204)
    })

    it('tells money that was never sent from a payment in doubt, in one forward too', async () => {
      await createReceipt(daysAgo(31), 'BLOCKED', [daysAgo(31)], true)
      const waiting = await OPEN.receipt(daysAgo(31))
      await prisma.remoteWalletForwardLeg.deleteMany({
        where: { receiptId: (await waiting()).id }
      })

      expect((await remove()).details).toMatchObject({
        unresolved: 2,
        unknownResult: 1,
        notForwarded: 2
      })
    })

    it('does not ask about what another wallet left', async () => {
      const mine = id
      const other = randomUUID()
      await prisma.remoteWallet.create({
        data: { id: other, userId: id, name: 'New', type: 'NWC', config: {} }
      })
      await OPEN.card(new Date(), paid.bolt11)
      for (const kind of KINDS) {
        if (kind !== 'card') await OPEN[kind](daysAgo(31))
      }

      id = other
      expect((await remove()).status).toBe(204)
      expect(wallet.card).not.toHaveBeenCalled()
      expect(wallet.link).not.toHaveBeenCalled()
      expect(wallet.mcp).not.toHaveBeenCalled()
      id = mine
      expect(await status()).toBe('ACTIVE')
    })

    it.each(['revoke', 'permanent'])('works the same to %s', async how => {
      if (how === 'permanent') {
        await prisma.remoteWallet.update({
          where: { id },
          data: { status: 'DEAD' }
        })
      }
      const read = await OPEN.card(daysAgo(400))
      const before = await read()

      expect((await remove(undefined, { how })).details.unresolved).toBe(1)
      expect((await remove(1, { how })).status).toBeLessThan(300)
      expect(await read()).toEqual(before)
    })

    it('is never confirmed through MCP', async () => {
      await OPEN.card(daysAgo(31))
      expect(
        await remove(1, { headers: { [MCP_CALL_HEADER]: '1' } })
      ).toMatchObject({ status: 409, details: { unresolved: 1 } })
      expect(await status()).toBe('ACTIVE')
    })

    describe('the wallet is asked first', () => {
      it.each([
        ['card', 'paid', 'SUCCEEDED'],
        ['card', 'failed', 'REJECTED'],
        ['link', 'paid', 'PAID'],
        ['link', 'failed', 'ACTIVE'],
        ['mcp', 'paid', 'SUCCEEDED'],
        ['mcp', 'failed', 'FAILED']
      ] as const)(
        'and what it proves settles a payment, however new: %s %s',
        async (kind, answer, result) => {
          const at = daysAgo(1)
          const read =
            kind === 'card'
              ? await OPEN.card(at, paid.bolt11)
              : await OPEN[kind](at)
          const proof = { preimage: paid.preimage, feesPaidSats: 0 }
          wallet[kind].mockResolvedValue(
            kind === 'link'
              ? answer === 'paid'
                ? { state: 'settled', ...proof }
                : { state: 'failed' }
              : answer === 'paid'
                ? proof
                : 'rejected'
          )

          expect((await remove()).status).toBe(204)

          expect((await read()).status).toBe(result)
          expect(wallet[kind]).toHaveBeenCalledExactlyOnceWith(paid.paymentHash)
          expect(wallet.pay).not.toHaveBeenCalled()
        }
      )

      it('when the wallet is revoked as well', async () => {
        await OPEN.mcp(daysAgo(1))
        wallet.mcp.mockResolvedValue('rejected')
        expect((await remove(undefined, { how: 'revoke' })).status).toBe(200)
      })

      it('about every one of them, the oldest included', async () => {
        const read = await OPEN.mcp(daysAgo(60))
        for (let i = 0; i < 6; i++) await OPEN.mcp(daysAgo(31), randomUUID())
        wallet.mcp.mockImplementation(async hash =>
          hash === paid.paymentHash
            ? { preimage: paid.preimage, feesPaidSats: 0 }
            : null
        )

        expect((await remove(7)).details.unresolved).toBe(6)
        expect((await read()).status).toBe('SUCCEEDED')
        expect(wallet.mcp).toHaveBeenCalledTimes(7)
        expect((await remove(6)).status).toBe(204)
      })

      it('and one it could not be asked about is not confirmed', async () => {
        await OPEN.mcp(daysAgo(31))
        // Its invoice can still be paid, so it is not looked up yet.
        await OPEN.card(daysAgo(31), signedInvoice().bolt11)

        expect(await remove(2)).toEqual({
          status: 409,
          details: { reason: 'UNCHECKED_PAYMENTS', unchecked: 1 }
        })
        expect(await status()).toBe('ACTIVE')
      })

      it('but not about a tap whose invoice can still be paid', async () => {
        await OPEN.card(new Date(), signedInvoice().bolt11)
        wallet.card.mockResolvedValue('rejected')

        expect((await remove()).details.reason).toBe('OPEN_PAYMENT')
        expect(wallet.card).not.toHaveBeenCalled()
      })

      describe('about a withdraw link', () => {
        const NOTED = 'WALLET_REPORTS_FAILED'

        it('even when it was looked up a moment ago', async () => {
          const read = await OPEN.link(daysAgo(31), {
            nextReconcileAt: new Date(Date.now() + 15_000)
          })
          wallet.link.mockResolvedValue({
            state: 'settled',
            preimage: paid.preimage
          })
          expect((await remove()).status).toBe(204)
          expect((await read()).status).toBe('PAID')
        })

        // The same rule as any other lookup: a day since the claim, and an
        // invoice nobody can pay any more.
        it.each([
          ['the claim is not a day old', 23 / 24, 7200, 'OPEN_PAYMENT'],
          ['the invoice can still be paid', 31, 0, 'UNRESOLVED_PAYMENTS'],
          ['it expired minutes ago', 31, 3900, 'UNRESOLVED_PAYMENTS']
        ])(
          'a failure does not release it while %s',
          async (_case, days, ageSeconds, reason) => {
            paid = signedInvoice({ ageSeconds })
            const read = await OPEN.link(daysAgo(days))
            wallet.link.mockResolvedValue({ state: 'failed' })

            expect((await remove()).details.reason).toBe(reason)
            expect(wallet.link).toHaveBeenCalledOnce()
            expect(await read()).toMatchObject({
              status: 'PENDING',
              paymentHash: paid.paymentHash,
              lastError: NOTED
            })
          }
        )

        it.each([
          [null, 'PENDING', 409],
          [NOTED, 'ACTIVE', 204]
        ])(
          'an expired invoice releases it only after a failure (%s)',
          async (lastError, result, code) => {
            const read = await OPEN.link(daysAgo(31), { lastError })
            wallet.link.mockResolvedValue({ state: 'expired' })

            expect((await remove()).status).toBe(code)
            expect((await read()).status).toBe(result)
          }
        )

        it('and one that does not answer was asked, after a few seconds', async () => {
          await OPEN.link(daysAgo(31))
          wallet.link.mockReturnValue(new Promise(() => {}))
          expect((await remove()).details.reason).toBe('UNRESOLVED_PAYMENTS')
        }, 10_000)
      })

      it('and a lookup that breaks proves nothing', async () => {
        await OPEN.link(daysAgo(31))
        wallet.link.mockRejectedValue(new Error('relay down'))
        expect((await remove()).details.unresolved).toBe(1)
      })
    })
  }
)
