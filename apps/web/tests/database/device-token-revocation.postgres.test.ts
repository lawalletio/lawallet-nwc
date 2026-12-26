import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'
import { qrJwtRevokeSchema } from '@/lib/validation/schemas'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const DAY_MS = 24 * 60 * 60 * 1000

describe.skipIf(!runDatabaseTests)(
  'device token revocations against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let revokeDeviceToken: typeof import('@/lib/auth/device-token').revokeDeviceToken
    let isDeviceTokenRevoked: typeof import('@/lib/auth/device-token').isDeviceTokenRevoked
    const admin = `admin-${randomUUID()}`
    const created: string[] = []

    function newJti() {
      const jti = randomUUID()
      created.push(jti)
      return jti
    }

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      ;({ revokeDeviceToken, isDeviceTokenRevoked } =
        await import('@/lib/auth/device-token'))
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.revokedDeviceToken.deleteMany({
        where: { jti: { in: created } }
      })
      await prisma.$disconnect()
    })

    it('reports a token as revoked only once it has been revoked', async () => {
      const jti = newJti()
      expect(await isDeviceTokenRevoked(jti)).toBe(false)

      await revokeDeviceToken(jti, admin)

      expect(await isDeviceTokenRevoked(jti)).toBe(true)
      expect(await isDeviceTokenRevoked(newJti())).toBe(false)
    })

    it('revoking twice keeps the first revocation', async () => {
      const jti = newJti()
      await revokeDeviceToken(jti, admin)
      const first = await prisma.revokedDeviceToken.findUniqueOrThrow({
        where: { jti }
      })

      await revokeDeviceToken(jti, 'someone-else')

      expect(
        await prisma.revokedDeviceToken.findMany({ where: { jti } })
      ).toEqual([first])
      expect(await isDeviceTokenRevoked(jti)).toBe(true)
    })

    it('an id typed in uppercase revokes the lowercase id the token carries', async () => {
      const jti = newJti()
      // The column is compared as case-sensitive text, so the request body
      // has to be lowercased before it gets here.
      const parsed = qrJwtRevokeSchema.parse({ jti: jti.toUpperCase() })

      await revokeDeviceToken(parsed.jti, admin)

      expect(await isDeviceTokenRevoked(jti)).toBe(true)
      expect(await isDeviceTokenRevoked(jti.toUpperCase())).toBe(false)
    })

    it('drops revocations older than the longest token lifetime', async () => {
      const expired = newJti()
      const live = newJti()
      await prisma.revokedDeviceToken.createMany({
        data: [
          {
            jti: expired,
            revokedBy: admin,
            createdAt: new Date(Date.now() - 31 * DAY_MS)
          },
          {
            jti: live,
            revokedBy: admin,
            createdAt: new Date(Date.now() - 29 * DAY_MS)
          }
        ]
      })

      await revokeDeviceToken(newJti(), admin)

      expect(await isDeviceTokenRevoked(expired)).toBe(false)
      expect(await isDeviceTokenRevoked(live)).toBe(true)
    })
  }
)
