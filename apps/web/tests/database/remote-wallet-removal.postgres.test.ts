import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The wallet itself is the only thing faked: it answers an empty balance.
vi.mock('@/lib/wallet/drivers', async importActual => ({
  ...(await importActual<object>()),
  driverForWallet: () => ({
    driver: { getBalance: async () => ({ balanceSats: 0 }) },
    config: {}
  })
}))
const authenticate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/unified-auth', async importActual => ({
  ...(await importActual<object>()),
  authenticate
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
import { DELETE, PATCH } from '@/app/api/remote-wallets/[id]/route'
import { findOperation } from '@/lib/mcp/catalog'
import { dispatchOperation } from '@/lib/mcp/dispatch'
import type { McpCaller } from '@/lib/mcp/types'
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
    const revoke = (walletId: string) =>
      PATCH(
        createNextRequest(`/api/remote-wallets/${walletId}`, {
          method: 'PATCH',
          body: { status: 'REVOKED' }
        }),
        createParamsPromise({ id: walletId })
      )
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

    it('does not touch the card of somebody else', async () => {
      await remove(old)
      expect(await card('foreign')).toMatchObject({ remoteWalletId: old })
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

    it.each([
      ['remoteWallets.delete', {}],
      ['remoteWallets.update', { status: 'REVOKED' }],
      ['remoteWallets.update', { status: 'DEAD' }]
    ])('is not moved by an assistant: %s %o', async (operation, args) => {
      const viaMcp = () =>
        dispatchOperation(findOperation(operation)!, { id: old, ...args }, {
          request: createNextRequest('/api/mcp', { method: 'POST' }),
          authorization: 'Bearer session'
        } as unknown as McpCaller)

      expect(await viaMcp()).toMatchObject({
        status: 409,
        body: {
          error: {
            message: expect.stringContaining('Remove it in the web app')
          }
        }
      })
      expect(await card('plain')).toMatchObject({ remoteWalletId: old })
      expect(await address('second')).toMatchObject({ remoteWalletId: old })
      expect(
        await prisma.remoteWallet.findUniqueOrThrow({ where: { id: old } })
      ).toMatchObject({ status: 'ACTIVE' })

      // One that serves nothing can still go.
      await prisma.card.updateMany({
        where: { userId: `owner-${id}` },
        data: { remoteWalletId: null }
      })
      await prisma.lightningAddress.delete({
        where: { username: `second-${id}` }
      })
      expect((await viaMcp()).status).toBeLessThan(300)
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
  }
)
