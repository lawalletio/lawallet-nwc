import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const secrets = vi.hoisted(() => ({
  keyVault: undefined as string | undefined,
  jwt: 'jwt-secret-0123456789abcdef0123456789abcdef'
}))
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    keyVault: { secret: secrets.keyVault },
    jwt: { secret: secrets.jwt }
  })
}))
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { decryptNsec, encryptNsec } from '@/lib/auth/key-vault'
import {
  countKeysSealedUnderJwtSecret,
  openManagedKey,
  reportKeysSealedUnderJwtSecret
} from '@/lib/auth/managed-key'
import { logger } from '@/lib/logger'

const JWT = secrets.jwt
const VAULT = 'key-vault-secret-0123456789abcdef0123456789abcdef'
const USER = '9c5b94b1-35ad-49bb-b118-8e8fc24abf80'
const KEY = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef'

/** An envelope written before the server had KEY_VAULT_SECRET. */
function sealedUnderJwt(userId = USER): Buffer {
  secrets.keyVault = undefined
  const envelope = encryptNsec(KEY, userId)
  secrets.keyVault = VAULT
  return envelope
}

const updateMany = () => vi.mocked(prismaMock.managedNostrKey.updateMany)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  secrets.jwt = JWT
  secrets.keyVault = VAULT
  updateMany().mockResolvedValue({ count: 1 })
})

describe('openManagedKey', () => {
  it('re-seals a key the fallback opened, so it survives a JWT_SECRET rotation', async () => {
    const old = sealedUnderJwt()

    expect(await openManagedKey(USER, old)).toBe(KEY)

    const [{ where, data }] = updateMany().mock.calls[0]
    // Guarded on the ciphertext that was read.
    expect(where).toEqual({ userId: USER, ciphertext: old })
    const resealed = data.ciphertext as Buffer
    secrets.jwt = 'a-rotated-jwt-secret-0123456789abcdef0123456789'
    expect(decryptNsec(resealed, USER)).toBe(KEY)
    expect(() => decryptNsec(old, USER)).toThrow()
  })

  it('leaves a key alone when KEY_VAULT_SECRET already sealed it', async () => {
    const envelope = encryptNsec(KEY, USER)
    expect(await openManagedKey(USER, envelope)).toBe(KEY)
    expect(updateMany()).not.toHaveBeenCalled()
  })

  it('leaves every key alone when there is no KEY_VAULT_SECRET', async () => {
    const envelope = sealedUnderJwt()
    secrets.keyVault = undefined
    expect(await openManagedKey(USER, envelope)).toBe(KEY)
    expect(updateMany()).not.toHaveBeenCalled()
  })

  it('still returns the key when the re-seal fails', async () => {
    updateMany().mockRejectedValue(new Error('database is down'))
    expect(await openManagedKey(USER, sealedUnderJwt())).toBe(KEY)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER }),
      'key_vault.reseal_failed'
    )
  })

  it('still returns the key when another request re-sealed it first', async () => {
    updateMany().mockResolvedValue({ count: 0 })
    expect(await openManagedKey(USER, sealedUnderJwt())).toBe(KEY)
    expect(logger.info).not.toHaveBeenCalled()
  })
})

describe('keys still sealed under JWT_SECRET', () => {
  it('counts only those, with KEY_VAULT_SECRET set', async () => {
    const other = encryptNsec(KEY, 'someone-else')
    vi.mocked(prismaMock.managedNostrKey.findMany).mockResolvedValue([
      { userId: USER, ciphertext: sealedUnderJwt() },
      { userId: 'user-2', ciphertext: encryptNsec(KEY, 'user-2') },
      // Opens with neither secret (bound to another user): not counted.
      { userId: 'user-3', ciphertext: other }
    ] as never)

    expect(await countKeysSealedUnderJwtSecret()).toBe(1)
  })

  it('counts every key without KEY_VAULT_SECRET', async () => {
    secrets.keyVault = undefined
    vi.mocked(prismaMock.managedNostrKey.count).mockResolvedValue(7)
    expect(await countKeysSealedUnderJwtSecret()).toBe(7)
    expect(prismaMock.managedNostrKey.findMany).not.toHaveBeenCalled()
  })

  it('warns at boot with the count, and says nothing at zero', async () => {
    vi.mocked(prismaMock.managedNostrKey.findMany).mockResolvedValue([])
    await reportKeysSealedUnderJwtSecret()
    expect(logger.warn).not.toHaveBeenCalled()

    vi.mocked(prismaMock.managedNostrKey.findMany).mockResolvedValue([
      { userId: USER, ciphertext: sealedUnderJwt() }
    ] as never)
    await reportKeysSealedUnderJwtSecret()
    expect(logger.warn).toHaveBeenCalledWith(
      { count: 1, keyVaultSecretSet: true },
      expect.stringContaining('still sealed under JWT_SECRET')
    )
  })

  it('never throws at boot', async () => {
    vi.mocked(prismaMock.managedNostrKey.findMany).mockRejectedValue(
      new Error('database is down')
    )
    await expect(reportKeysSealedUnderJwtSecret()).resolves.toBeUndefined()
  })
})
