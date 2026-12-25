import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { createPrismaClient } from '@/lib/create-prisma-client'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

const secrets = {
  keyVault: undefined as string | undefined,
  jwt: 'jwt-secret-0123456789abcdef0123456789abcdef'
}
const VAULT = 'key-vault-secret-0123456789abcdef0123456789abcdef'
const KEY = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef'

describe.skipIf(!runDatabaseTests)(
  're-sealing a custodied key against PostgreSQL',
  () => {
    let prisma: PrismaClient
    let vault: typeof import('@/lib/auth/key-vault')
    let managed: typeof import('@/lib/auth/managed-key')
    const info = vi.fn()
    const userId = randomUUID()

    beforeAll(async () => {
      if (!databaseUrl || !runDatabaseTests) return
      prisma = createPrismaClient(databaseUrl)
      vi.resetModules()
      vi.doMock('@/lib/prisma', () => ({ prisma }))
      vi.doMock('@/lib/config', () => ({
        getConfig: () => ({
          keyVault: { secret: secrets.keyVault },
          jwt: { secret: secrets.jwt }
        })
      }))
      vi.doMock('@/lib/logger', () => ({
        logger: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
      }))
      vault = await import('@/lib/auth/key-vault')
      managed = await import('@/lib/auth/managed-key')
      await prisma.user.create({
        data: { id: userId, pubkey: randomBytes(32).toString('hex') }
      })
    })

    afterAll(async () => {
      if (!databaseUrl || !runDatabaseTests || !prisma) return
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.resetModules()
    })

    it('re-seals once when the key is opened by several requests at once', async () => {
      // Sealed before the server had KEY_VAULT_SECRET.
      const old = vault.encryptNsec(KEY, userId)
      await prisma.managedNostrKey.create({
        data: { userId, ciphertext: Buffer.from(old) }
      })
      secrets.keyVault = VAULT

      const opened = await Promise.all(
        Array.from({ length: 5 }, () => managed.openManagedKey(userId, old))
      )

      expect(opened).toEqual(Array(5).fill(KEY))
      expect(
        info.mock.calls.filter(c => c[1] === 'key_vault.resealed')
      ).toHaveLength(1)
      expect((await managed.countManagedKeys()).underJwtSecret).toBe(0)

      // The stored key no longer depends on JWT_SECRET.
      const row = await prisma.managedNostrKey.findUniqueOrThrow({
        where: { userId }
      })
      secrets.jwt = 'a-rotated-jwt-secret-0123456789abcdef0123456789'
      expect(vault.decryptNsec(row.ciphertext, userId)).toBe(KEY)
    })
  }
)
