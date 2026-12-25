import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const payInvoice = vi.hoisted(() => vi.fn())
// The wallet itself is the only thing faked: it answers an empty balance.
vi.mock('@/lib/wallet/drivers', async importActual => ({
  ...(await importActual<object>()),
  driverForWallet: () => ({
    driver: {
      getBalance: async () => ({ balanceSats: 0 }),
      payInvoice,
      lookupPayment: async () => ({ state: 'unknown' })
    },
    config: { mode: 'SEND_RECEIVE' }
  })
}))
const authenticate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<object>()),
  authenticate,
  authenticateWithPermission: authenticate
}))
const fireAndForget = vi.hoisted(() => vi.fn())
vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<object>()),
  logActivity: { fireAndForget }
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

import { prisma } from '@/lib/prisma'
import type {
  CardPaymentStatus,
  McpPaymentStatus,
  Prisma,
  RemoteWalletForwardAttemptStatus,
  RemoteWalletForwardReceiptStatus,
  WithdrawLinkStatus
} from '@/lib/generated/prisma'
import { POST as claimCard } from '@/app/api/activation-tokens/[id]/claim/route'
import { PATCH as updateCard } from '@/app/api/cards/[id]/route'
import { DELETE, PATCH } from '@/app/api/remote-wallets/[id]/route'
import { PUT as updateAddress } from '@/app/api/wallet/addresses/[username]/route'
import { PATCH as updateOwnCard } from '@/app/api/wallet/cards/[id]/route'
import { claimCardPaymentAttempt } from '@/lib/card-payments/attempts'
import { findOperation } from '@/lib/mcp/catalog'
import { dispatchOperation } from '@/lib/mcp/dispatch'
import type { McpCaller } from '@/lib/mcp/types'
import { claimWithdrawLink } from '@/lib/withdraw-links/claim'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

describe.skipIf(!runDatabaseTests)(
  'what a removed wallet served (real Postgres)',
  () => {
    const userIds: string[] = []
    const designIds: string[] = []
    let id = ''
    let main = ''
    let old = ''

    const address = (name: string) =>
      prisma.lightningAddress.findUniqueOrThrow({
        where: { username: `${name}-${id}` },
        select: { mode: true, remoteWalletId: true }
      })
    const card = (name: string) =>
      prisma.card.findUniqueOrThrow({
        where: { id: `${name}-${id}` },
        select: { remoteWalletId: true, disabledAt: true, blockedAt: true }
      })

    const walletStatus = async (walletId: string) =>
      (await prisma.remoteWallet.findUniqueOrThrow({ where: { id: walletId } }))
        .status

    async function createUser(name: string) {
      const user = await prisma.user.create({
        data: {
          id: `${name}-${id}`,
          pubkey: (randomUUID() + randomUUID()).replaceAll('-', '')
        }
      })
      userIds.push(user.id)
      return user
    }

    beforeEach(async () => {
      fireAndForget.mockReset()
      id = randomUUID()
      main = `main-${id}`
      old = `old-${id}`
      const owner = await createUser('owner')
      const other = await createUser('other')
      authenticate.mockResolvedValue({
        pubkey: owner.pubkey,
        role: 'USER',
        method: 'jwt'
      })
      for (const [walletId, name] of [
        [main, 'Main'],
        [old, 'Old']
      ]) {
        await prisma.remoteWallet.create({
          data: {
            id: walletId,
            userId: owner.id,
            name,
            type: 'NWC',
            config: {},
            isDefault: name === 'Main'
          }
        })
      }
      await prisma.lightningAddress.createMany({
        data: [
          { username: `first-${id}`, isPrimary: true, remoteWalletId: main },
          { username: `second-${id}`, remoteWalletId: old },
          { username: `third-${id}`, remoteWalletId: main }
        ].map(row => ({ ...row, userId: owner.id, mode: 'CUSTOM_NWC' }))
      })
      const design = await prisma.cardDesign.create({
        data: { id, imageUrl: '/x.png', description: 'x', userId: owner.id }
      })
      designIds.push(design.id)
      const date = new Date('2026-01-01')
      await prisma.card.createMany({
        data: [
          { id: `plain-${id}`, userId: owner.id },
          { id: `disabled-${id}`, userId: owner.id, disabledAt: date },
          { id: `blocked-${id}`, userId: owner.id, blockedAt: date },
          { id: `foreign-${id}`, userId: other.id }
        ].map(row => ({ ...row, designId: design.id, remoteWalletId: old }))
      })
    })

    afterAll(async () => {
      await prisma.card.deleteMany({ where: { designId: { in: designIds } } })
      await prisma.cardDesign.deleteMany({ where: { id: { in: designIds } } })
      await prisma.user.deleteMany({ where: { id: { in: userIds } } })
      await prisma.oAuthClient.deleteMany({ where: { id: { in: designIds } } })
      await prisma.$disconnect()
    })

    const remove = (walletId: string, permanent = false) =>
      DELETE(
        createNextRequest(`/api/remote-wallets/${walletId}`, {
          method: 'DELETE',
          searchParams: permanent ? { permanent: 'true' } : undefined
        }),
        createParamsPromise({ id: walletId })
      )
    const setStatus = (status: 'REVOKED' | 'DISABLED') => (walletId: string) =>
      PATCH(
        createNextRequest(`/api/remote-wallets/${walletId}`, {
          method: 'PATCH',
          body: { status }
        }),
        createParamsPromise({ id: walletId })
      )
    const revoke = setStatus('REVOKED')
    const disable = setStatus('DISABLED')
    const removeArchived = async (walletId: string) => {
      await prisma.remoteWallet.update({
        where: { id: walletId },
        data: { status: 'DEAD' }
      })
      return remove(walletId, true)
    }

    it.each([
      ['deleted', remove],
      ['revoked', revoke],
      ['removed for good', removeArchived]
    ])('goes to the primary wallet when it is %s', async (_, retire) => {
      expect((await retire(old)).ok).toBe(true)

      // A card without a wallet of its own pays from the primary one.
      expect(await card('plain')).toMatchObject({ remoteWalletId: null })
      expect(await address('second')).toEqual({
        mode: 'CUSTOM_NWC',
        remoteWalletId: main
      })
      expect(await address('first')).toEqual({
        mode: 'CUSTOM_NWC',
        remoteWalletId: main
      })
      expect(fireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'nwc.wallet_removed',
          message:
            'Wallet "Old" removed (cards: 3, addresses: 1 now on "Main")',
          metadata: expect.objectContaining({
            walletId: old,
            movedToWalletId: main,
            usernames: [`second-${id}`]
          })
        })
      )
    })

    it('leaves a disabled or blocked card that way', async () => {
      await remove(old)

      expect(await card('disabled')).toEqual({
        remoteWalletId: null,
        disabledAt: new Date('2026-01-01'),
        blockedAt: null
      })
      expect(await card('blocked')).toEqual({
        remoteWalletId: null,
        disabledAt: null,
        blockedAt: new Date('2026-01-01')
      })
    })

    it('does not touch what belongs to somebody else', async () => {
      await prisma.lightningAddress.create({
        data: {
          username: `foreign-${id}`,
          userId: `other-${id}`,
          mode: 'CUSTOM_NWC',
          remoteWalletId: old
        }
      })
      await remove(old)
      expect(await card('foreign')).toMatchObject({ remoteWalletId: old })
      expect(await address('foreign')).toEqual({
        mode: 'CUSTOM_NWC',
        remoteWalletId: old
      })
    })

    it('is left without a wallet when the primary one is removed', async () => {
      await prisma.card.update({
        where: { id: `plain-${id}` },
        data: { remoteWalletId: main }
      })

      expect((await remove(main)).status).toBe(204)

      const idle = { mode: 'IDLE', remoteWalletId: null }
      expect(await address('first')).toEqual(idle)
      expect(await address('third')).toEqual(idle)
      expect(await card('plain')).toMatchObject({ remoteWalletId: null })
      // On another wallet, so it keeps working.
      expect(await address('second')).toMatchObject({ remoteWalletId: old })
    })

    it('is left without a wallet when the primary one is disabled', async () => {
      await prisma.remoteWallet.update({
        where: { id: main },
        data: { status: 'DISABLED' }
      })

      await remove(old)

      expect(await address('second')).toEqual({
        mode: 'IDLE',
        remoteWalletId: null
      })
    })

    it('does not go to a primary wallet that is being removed too', async () => {
      let commit!: () => void
      const gate = new Promise<void>(resolve => (commit = resolve))
      let locked!: () => void
      const holding = new Promise<void>(resolve => (locked = resolve))
      const removingMain = prisma.$transaction(async tx => {
        await tx.remoteWallet.update({
          where: { id: main },
          data: { status: 'REVOKED' }
        })
        locked()
        await gate
      })
      await holding

      const removingOld = remove(old)
      // It has to wait for the other removal, so it cannot finish first.
      await Promise.race([
        removingOld,
        new Promise(resolve => setTimeout(resolve, 1500))
      ])
      commit()
      await removingMain

      expect((await removingOld).status).toBe(204)
      expect(await address('second')).toEqual({
        mode: 'IDLE',
        remoteWalletId: null
      })
    })

    describe('through MCP', () => {
      const viaMcp = (
        operation: string,
        args: Record<string, unknown>
      ): Promise<{ status: number; body: unknown }> =>
        dispatchOperation(findOperation(operation)!, args, {
          request: createNextRequest('/api/mcp', { method: 'POST' }),
          authorization: 'Bearer session'
        } as unknown as McpCaller)
      const WAYS = [
        ['remoteWallets.delete', {}],
        ['remoteWallets.update', { status: 'REVOKED' }],
        ['remoteWallets.update', { status: 'DEAD' }]
      ] as const
      const removeCards = () =>
        prisma.card.updateMany({
          where: { userId: `owner-${id}` },
          data: { remoteWalletId: null }
        })
      const removeAddress = (name: string) =>
        prisma.lightningAddress.delete({ where: { username: `${name}-${id}` } })

      it.each(
        WAYS.flatMap(([operation, args]) =>
          (['a card', 'an address', 'the primary address'] as const).map(
            serves => ({ operation, args, serves })
          )
        )
      )(
        'is refused by $operation $args with only $serves on it',
        async ({ operation, args, serves }) => {
          if (serves !== 'a card') await removeCards()
          if (serves !== 'an address') await removeAddress('second')
          if (serves === 'the primary address') await removeAddress('third')
          const walletId = serves === 'the primary address' ? main : old
          const before = [await address('first'), await card('plain')]

          expect(
            await viaMcp(operation, { id: walletId, ...args })
          ).toMatchObject({
            status: 409,
            body: {
              error: {
                message: expect.stringContaining('Remove it in the web app')
              }
            }
          })

          expect([await address('first'), await card('plain')]).toEqual(before)
          expect(await walletStatus(walletId)).toBe('ACTIVE')
        }
      )

      it.each(WAYS)(
        'goes through with %s %o once it serves nothing',
        async (operation, args) => {
          await removeCards()
          await removeAddress('second')

          expect(
            (await viaMcp(operation, { id: old, ...args })).status
          ).toBeLessThan(300)
        }
      )
    })

    it('stays where it is while a payment has no final result', async () => {
      const attempt = {
        requestId: id,
        cardId: `plain-${id}`,
        counter: 1,
        walletId: old,
        paymentHash: id,
        bolt11: 'lnbc1',
        amountMsats: BigInt(1000),
        transport: 'DIRECT' as const,
        status: 'UNKNOWN' as const
      }
      await prisma.cardPaymentAttempt.create({ data: attempt })

      expect((await remove(old)).status).toBe(409)
      expect(await card('plain')).toMatchObject({ remoteWalletId: old })
      expect(
        await prisma.remoteWallet.findUniqueOrThrow({ where: { id: old } })
      ).toMatchObject({ status: 'ACTIVE' })

      await prisma.cardPaymentAttempt.update({
        where: { requestId: id },
        data: { status: 'REJECTED' }
      })
      expect((await remove(old)).status).toBe(204)
      // The attempt still names the wallet it was sent from.
      expect(
        await prisma.cardPaymentAttempt.findUniqueOrThrow({
          where: { requestId: id }
        })
      ).toMatchObject({ walletId: old })
    })

    /** Every kind of payment a removal looks at, out of one wallet. */
    const PAYMENTS = {
      card: (walletId: string, status: CardPaymentStatus) =>
        prisma.cardPaymentAttempt.create({
          data: {
            requestId: randomUUID(),
            cardId: `foreign-${id}`,
            counter: ++counter,
            walletId,
            paymentHash: randomUUID(),
            bolt11: 'lnbc1',
            amountMsats: BigInt(1000),
            transport: 'DIRECT',
            status
          }
        }),
      // On a finished receipt, as the leftover of a routing reserve is.
      forward: (walletId: string, status: RemoteWalletForwardAttemptStatus) =>
        createReceipt(walletId, 'COMPLETED', {
          status: 'PENDING',
          residual: true,
          attempts: {
            create: {
              attemptNo: 1,
              bolt11: 'lnbc1',
              paymentHash: randomUUID(),
              amountMsats: BigInt(1000),
              expiresAt: new Date(),
              requestId: randomUUID(),
              status
            }
          }
        }),
      link: (walletId: string, status: WithdrawLinkStatus) =>
        prisma.withdrawLink.create({
          data: {
            userId: `owner-${id}`,
            walletId,
            amountSats: 1,
            expiresAt: new Date(),
            tokenHash: randomUUID(),
            tokenEnc: 'x',
            status
          }
        }),
      mcp: async (walletId: string, status: McpPaymentStatus) => {
        await prisma.oAuthClient.upsert({
          where: { id },
          create: { id, name: 'x', redirectUris: [] },
          update: {}
        })
        await prisma.oAuthGrant.upsert({
          where: { id },
          create: {
            id,
            clientId: id,
            userId: `owner-${id}`,
            resource: 'x'
          },
          update: {}
        })
        await prisma.mcpPayment.create({
          data: {
            grantId: id,
            userId: `owner-${id}`,
            walletId,
            paymentHash: randomUUID(),
            bolt11: 'lnbc1',
            amountSats: 1,
            status
          }
        })
      }
    }
    let counter = 0

    async function createReceipt(
      walletId: string,
      status: RemoteWalletForwardReceiptStatus,
      leg: Omit<
        Prisma.RemoteWalletForwardLegCreateWithoutReceiptInput,
        'position' | 'destination' | 'allocationBps' | 'requestedAmountMsats'
      >
    ) {
      const action = await prisma.remoteWalletReceiveAction.upsert({
        where: { remoteWalletId: walletId },
        create: { remoteWalletId: walletId },
        update: {}
      })
      const revision = { actionId: action.id, revision: 1 }
      const { id: revisionId } =
        await prisma.remoteWalletReceiveActionRevision.upsert({
          where: { actionId_revision: revision },
          create: revision,
          update: {}
        })
      await prisma.remoteWalletForwardReceipt.create({
        data: {
          actionId: action.id,
          revisionId,
          walletId,
          userId: `owner-${id}`,
          eventKey: randomUUID(),
          sourcePaymentHash: randomUUID(),
          grossAmountMsats: BigInt(1000),
          retainedFeeMsats: BigInt(0),
          targetAmountMsats: BigInt(1000),
          configRevision: 1,
          sourceSettledAt: new Date(),
          status,
          legs: {
            create: {
              position: 0,
              destination: 'a@example.com',
              allocationBps: 10000,
              requestedAmountMsats: BigInt(1000),
              ...leg
            }
          }
        }
      })
    }

    it.each([
      ['A card payment', () => PAYMENTS.card(old, 'PENDING')],
      ['A card payment', () => PAYMENTS.card(old, 'UNKNOWN')],
      ['An automatic forward', () => PAYMENTS.forward(old, 'PENDING')],
      ['An automatic forward', () => PAYMENTS.forward(old, 'UNKNOWN')],
      ['A withdraw link payment', () => PAYMENTS.link(old, 'PENDING')],
      [
        'A payment sent by a connected assistant',
        () => PAYMENTS.mcp(old, 'PENDING')
      ],
      [
        'A payment sent by a connected assistant',
        () => PAYMENTS.mcp(old, 'UNKNOWN')
      ],
      [
        'still has to forward',
        () => createReceipt(old, 'RECEIVED', { status: 'READY' })
      ],
      [
        'still has to forward',
        () => createReceipt(old, 'FORWARDING', { status: 'PENDING' })
      ],
      [
        'still has to forward',
        () => createReceipt(old, 'PARTIAL', { status: 'READY' })
      ],
      [
        'still has to forward',
        () => createReceipt(old, 'BLOCKED', { status: 'REJECTED' })
      ]
    ])('is not removed while it is open: %s (%#)', async (what, open) => {
      await open()

      const res = await remove(old)

      expect(res.status).toBe(409)
      expect((await res.json()).error.message).toContain(what)
      expect(await walletStatus(old)).toBe('ACTIVE')
      expect(await address('second')).toMatchObject({ remoteWalletId: old })
    })

    it('is removed with everything finished, whatever another wallet has open', async () => {
      for (const status of ['SUCCEEDED', 'REJECTED'] as const) {
        await PAYMENTS.card(old, status)
      }
      for (const status of ['SUCCEEDED', 'REJECTED', 'EXPIRED'] as const) {
        await PAYMENTS.forward(old, status)
      }
      await createReceipt(old, 'RETAINED', { status: 'SUPERSEDED' })
      for (const status of ['ACTIVE', 'PAID', 'REVOKED'] as const) {
        await PAYMENTS.link(old, status)
      }
      for (const status of ['SUCCEEDED', 'FAILED'] as const) {
        await PAYMENTS.mcp(old, status)
      }
      await PAYMENTS.card(main, 'UNKNOWN')
      await PAYMENTS.forward(main, 'UNKNOWN')
      await PAYMENTS.link(main, 'PENDING')
      await PAYMENTS.mcp(main, 'UNKNOWN')
      await createReceipt(main, 'BLOCKED', { status: 'READY' })

      expect((await remove(old)).status).toBe(204)
    })

    describe('while it is being removed', () => {
      /** Runs `action` while the removal is written but not committed yet. */
      async function duringRemoval<T>(action: () => Promise<T>): Promise<T> {
        let commit!: () => void
        const gate = new Promise<void>(resolve => (commit = resolve))
        let locked!: () => void
        const holding = new Promise<void>(resolve => (locked = resolve))
        const removing = prisma.$transaction(async tx => {
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(hashtextextended(${old}, 0))
          `
          await tx.remoteWallet.update({
            where: { id: old },
            data: { status: 'REVOKED' }
          })
          locked()
          await gate
        })
        await holding
        const using = action()
        // Long enough for it to finish, if nothing made it wait.
        await Promise.race([
          using,
          new Promise(resolve => setTimeout(resolve, 1000))
        ])
        commit()
        await removing
        return using
      }
      const send = (method: string, path: string, body: object) =>
        createNextRequest(path, { method, body })

      it.each([
        [
          'by its owner',
          () =>
            updateOwnCard(
              send('PATCH', `/api/wallet/cards/free-${id}`, {
                remoteWalletId: old
              }),
              createParamsPromise({ id: `free-${id}` })
            )
        ],
        [
          'by an operator',
          () =>
            updateCard(
              send('PATCH', `/api/cards/free-${id}`, { remoteWalletId: old }),
              createParamsPromise({ id: `free-${id}` })
            )
        ],
        [
          'when it is activated',
          async () => {
            const token = await prisma.cardActivationToken.create({
              data: { cardId: `free-${id}`, qrPayload: 'x' }
            })
            return claimCard(
              send('POST', `/api/activation-tokens/${token.id}/claim`, {
                remoteWalletId: old
              }),
              createParamsPromise({ id: token.id })
            )
          }
        ]
      ])('a card is not linked to it %s', async (_, link) => {
        await prisma.card.create({
          data: { id: `free-${id}`, designId: id, userId: `owner-${id}` }
        })

        const res = await duringRemoval(link)
        expect(res.status).toBe(400)
        expect((await res.json()).error.message).toBe('Unknown wallet')
        expect(await card('free')).toMatchObject({ remoteWalletId: null })
      })

      it('an address is not pointed at it', async () => {
        // The route takes 16 characters at most.
        const username = id.replaceAll('-', '').slice(0, 16)
        await prisma.lightningAddress.create({
          data: { username, userId: `owner-${id}`, mode: 'IDLE' }
        })

        const res = await duringRemoval(() =>
          updateAddress(
            send('PUT', `/api/wallet/addresses/${username}`, {
              mode: 'CUSTOM_NWC',
              remoteWalletId: old
            }),
            createParamsPromise({ username })
          )
        )

        expect(res.status).toBe(400)
        expect((await res.json()).error.message).toBe('Unknown wallet')
        expect(
          await prisma.lightningAddress.findUniqueOrThrow({
            where: { username }
          })
        ).toMatchObject({ mode: 'IDLE', remoteWalletId: null })
      })

      it('it does not become the primary wallet', async () => {
        const res = await duringRemoval(() =>
          PATCH(
            send('PATCH', `/api/remote-wallets/${old}`, { isDefault: true }),
            createParamsPromise({ id: old })
          )
        )

        expect(res.status).toBe(400)
        expect((await res.json()).error.message).toContain('archived wallet')
        expect(await address('first')).toMatchObject({ remoteWalletId: main })
      })

      /** Keeps `lock`'s rows locked until the returned function is called. */
      async function hold(
        lock: (tx: Prisma.TransactionClient) => Promise<unknown>
      ): Promise<() => Promise<void>> {
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        let locked!: () => void
        const holding = new Promise<void>(resolve => (locked = resolve))
        const holder = prisma.$transaction(
          async tx => {
            await lock(tx)
            locked()
            await gate
          },
          { timeout: 10_000 }
        )
        await holding
        return () => {
          release()
          return holder
        }
      }
      /**
       * Stops a removal after it wrote the wallet and before it reaches the
       * cards.
       */
      async function holdReceiveAction() {
        await prisma.remoteWalletReceiveAction.create({
          data: { remoteWalletId: old }
        })
        return hold(
          tx => tx.$queryRaw`
            SELECT "id" FROM "RemoteWalletReceiveAction"
            WHERE "remoteWalletId" = ${old} FOR UPDATE
          `
        )
      }

      describe('a withdraw link of it', () => {
        /** Waits until the statement that starts with `sql` waits for a lock. */
        const waitsAt = (sql: string) =>
          vi.waitFor(
            async () => {
              const blocked = await prisma.$queryRaw<unknown[]>`
                SELECT "pid" FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
                  AND starts_with(ltrim("query", E' \\n'), ${sql})
              `
              expect(blocked).toHaveLength(1)
            },
            { timeout: 4000 }
          )
        const CLAIM = 'WITH source AS'
        const WALLET_WRITE = 'UPDATE "public"."RemoteWallet" SET'
        const readLink = (linkId: string) =>
          prisma.withdrawLink.findUniqueOrThrow({
            where: { id: linkId },
            include: { attempts: true }
          })
        async function newLink() {
          payInvoice.mockReset()
          return prisma.withdrawLink.create({
            data: {
              userId: `owner-${id}`,
              walletId: old,
              amountSats: 1000,
              expiresAt: new Date(Date.now() + 3_600_000),
              tokenHash: randomUUID(),
              tokenEnc: 'x'
            }
          })
        }

        it.each([
          ['deleted', remove, 'REVOKED'],
          ['revoked', revoke, 'REVOKED'],
          ['disabled', disable, 'DISABLED']
        ])(
          'is not claimed once the wallet is being %s, and both finish',
          async (_, retire, status) => {
            const link = await newLink()
            const release = await holdReceiveAction()
            const retiring = retire(old)
            await waitsAt('UPDATE "public"."RemoteWalletReceiveAction"')
            const claiming = claimWithdrawLink(
              link,
              signedInvoice().bolt11
            ).catch((err: unknown) => err)
            await waitsAt(CLAIM)
            await release()

            const [retired, claim] = await Promise.all([retiring, claiming])
            expect(retired.ok).toBe(true)
            expect(claim).toMatchObject({ reason: 'UNAVAILABLE' })
            expect(await walletStatus(old)).toBe(status)
            expect(payInvoice).not.toHaveBeenCalled()
            // Nothing was recorded: neither the claim nor its hash.
            expect(await readLink(link.id)).toEqual({ ...link, attempts: [] })
          }
        )

        it.each([
          ['deleted', remove, 409, 'ACTIVE'],
          ['revoked', revoke, 409, 'ACTIVE'],
          ['disabled', disable, 200, 'DISABLED']
        ])(
          'claimed just before the wallet is %s is seen by it, and is paid once',
          async (_, retire, answer, status) => {
            const link = await newLink()
            const inv = signedInvoice()
            let settle!: () => void
            payInvoice.mockReturnValue(
              new Promise(resolve => {
                settle = () => resolve({ preimage: inv.preimage })
              })
            )
            // The claim has the wallet and waits for its link.
            const release = await hold(
              tx =>
                tx.$queryRaw`SELECT 1 FROM "WithdrawLink" WHERE "id" = ${link.id} FOR UPDATE`
            )
            const claiming = claimWithdrawLink(link, inv.bolt11)
            await waitsAt(CLAIM)
            const retiring = retire(old)
            await waitsAt(WALLET_WRITE)
            await release()

            const retired = await retiring
            expect(retired.status).toBe(answer)
            if (answer === 409) {
              expect((await retired.json()).error.message).toContain(
                'A withdraw link payment'
              )
            }
            expect(await walletStatus(old)).toBe(status)
            settle()
            await expect(claiming).resolves.toBe('PAID')
            expect(payInvoice).toHaveBeenCalledOnce()
            expect(await readLink(link.id)).toMatchObject({
              status: 'PAID',
              attempt: 1,
              paymentHash: inv.paymentHash,
              attempts: [{ paymentHash: inv.paymentHash }]
            })
          }
        )
      })

      it('a tap that read it before does not pay from it, and both finish', async () => {
        const cid = randomUUID().replaceAll('-', '').slice(0, 14)
        await prisma.ntag424.create({
          data: { cid, k0: '0', k1: '1', k2: '2', k3: '3', k4: '4', ctr: 1 }
        })
        await prisma.card.update({
          where: { id: `plain-${id}` },
          data: { ntag424Cid: cid }
        })
        const release = await holdReceiveAction()
        const waiting = (sessions: number) =>
          vi.waitFor(
            async () => {
              const blocked = await prisma.$queryRaw<unknown[]>`
                SELECT "pid" FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
              `
              expect(blocked).toHaveLength(sessions)
            },
            { timeout: 4000 }
          )

        const removing = remove(old)
        await waiting(1)
        const claiming = claimCardPaymentAttempt({
          cardId: `plain-${id}`,
          ntag424Cid: cid,
          counter: 2,
          walletId: old,
          paymentHash: 'ab'.repeat(32),
          bolt11: 'lnbc1',
          amountMsats: 1000,
          transport: 'DIRECT'
        })
        await Promise.race([claiming, waiting(2)])
        await release()

        const [removed, claim] = await Promise.all([removing, claiming])
        expect(removed.status).toBe(204)
        expect(claim).toEqual({ outcome: 'NOT_CLAIMED' })
        expect(
          await prisma.cardPaymentAttempt.count({ where: { walletId: old } })
        ).toBe(0)
        // The same tap still works once the card has a wallet.
        expect(
          await prisma.ntag424.findUniqueOrThrow({ where: { cid } })
        ).toMatchObject({ ctr: 1 })
        await prisma.card.update({
          where: { id: `plain-${id}` },
          data: { ntag424Cid: null }
        })
        await prisma.ntag424.delete({ where: { cid } })
      })
    })
  }
)
