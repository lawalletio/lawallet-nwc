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

import * as vault from '@/lib/auth/key-vault'
import { decryptNsec, encryptNsec } from '@/lib/auth/key-vault'
import {
  countManagedKeys,
  openManagedKey,
  reportManagedKeys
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

  it('writes nothing when the new envelope does not open', async () => {
    const old = sealedUnderJwt()
    const broken = encryptNsec(KEY, 'someone-else')
    const seal = vi.spyOn(vault, 'encryptNsec').mockReturnValue(broken)
    try {
      expect(await openManagedKey(USER, old)).toBe(KEY)
    } finally {
      seal.mockRestore()
    }
    expect(updateMany()).not.toHaveBeenCalled()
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

describe('custodied keys at boot', () => {
  const stored = (...keys: { userId: string; ciphertext: Buffer }[]) =>
    vi
      .mocked(prismaMock.managedNostrKey.findMany)
      .mockResolvedValue(keys as never)

  it('counts the keys under JWT_SECRET apart from the ones nothing opens', async () => {
    const lost = encryptNsec(KEY, 'someone-else') // bound to another user
    stored(
      { userId: USER, ciphertext: sealedUnderJwt() },
      { userId: 'user-2', ciphertext: encryptNsec(KEY, 'user-2') },
      { userId: 'user-3', ciphertext: lost }
    )
    expect(await countManagedKeys()).toEqual({
      underJwtSecret: 1,
      unreadable: 1
    })
  })

  it('counts every key it opens without KEY_VAULT_SECRET', async () => {
    const underVault = encryptNsec(KEY, 'user-2')
    stored(
      { userId: USER, ciphertext: sealedUnderJwt() },
      // Re-sealed before KEY_VAULT_SECRET was removed.
      { userId: 'user-2', ciphertext: underVault }
    )
    secrets.keyVault = undefined
    expect(await countManagedKeys()).toEqual({
      underJwtSecret: 1,
      unreadable: 1
    })
  })

  it('says so when none is left under JWT_SECRET', async () => {
    stored({ userId: USER, ciphertext: encryptNsec(KEY, USER) })
    await reportManagedKeys()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      'key_vault: no custodied key depends on JWT_SECRET'
    )
  })

  it.each([
    [VAULT, 'still sealed under JWT_SECRET'],
    [undefined, 'Set KEY_VAULT_SECRET before']
  ])('warns about keys under JWT_SECRET', async (keyVault, message) => {
    stored({ userId: USER, ciphertext: sealedUnderJwt() })
    secrets.keyVault = keyVault
    await reportManagedKeys()
    expect(logger.warn).toHaveBeenCalledOnce()
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      { count: 1, keyVaultSecretSet: !!keyVault },
      expect.stringContaining(message)
    )
  })

  it('warns when JWT_SECRET changed too early', async () => {
    stored({ userId: USER, ciphertext: sealedUnderJwt() })
    secrets.jwt = 'a-rotated-jwt-secret-0123456789abcdef0123456789'
    await reportManagedKeys()
    expect(logger.warn).toHaveBeenCalledOnce()
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      { count: 1, keyVaultSecretSet: true },
      expect.stringContaining('put the earlier value back')
    )
  })

  it('never throws', async () => {
    vi.mocked(prismaMock.managedNostrKey.findMany).mockRejectedValue(
      new Error('database is down')
    )
    await expect(reportManagedKeys()).resolves.toBeUndefined()
  })
})
