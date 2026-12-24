import { encryptNsec, openNsec } from '@/lib/auth/key-vault'
import { getConfig } from '@/lib/config'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'

/**
 * Decrypts an account's custodied key. A key that only the `JWT_SECRET`
 * fallback could open, on a server that has `KEY_VAULT_SECRET`, is sealed
 * again under `KEY_VAULT_SECRET` on the way out: until then, rotating
 * `JWT_SECRET` would lose it.
 *
 * @throws {VaultDecryptError} As `decryptNsec` does. A failed re-seal never
 *   throws: the caller still gets the key.
 */
export async function openManagedKey(
  userId: string,
  ciphertext: Uint8Array
): Promise<string> {
  const { secretHex, viaFallback } = openNsec(ciphertext, userId)
  if (viaFallback) {
    try {
      // Guarded on the ciphertext just read. Of two requests re-sealing at
      // once one wins and the other changes nothing, and a key a merge moved
      // or replaced meanwhile is left alone.
      const { count } = await prisma.managedNostrKey.updateMany({
        where: { userId, ciphertext: Buffer.from(ciphertext) },
        data: { ciphertext: Buffer.from(encryptNsec(secretHex, userId)) }
      })
      if (count === 1) logger.info({ userId }, 'key_vault.resealed')
    } catch (err) {
      logger.warn({ err, userId }, 'key_vault.reseal_failed')
    }
  }
  return secretHex
}

/**
 * How many custodied keys rotating `JWT_SECRET` would lose: all of them
 * without `KEY_VAULT_SECRET`, otherwise the ones not yet sealed under it.
 */
export async function countKeysSealedUnderJwtSecret(): Promise<number> {
  if (!getConfig().keyVault.secret) return prisma.managedNostrKey.count()
  // ponytail: reads every custodied key (about 80 bytes a row) because the
  // envelope does not say which secret sealed it. Add a marker column if this
  // table outgrows a boot-time scan.
  const keys = await prisma.managedNostrKey.findMany({
    select: { userId: true, ciphertext: true }
  })
  return keys.filter(key => {
    try {
      return openNsec(key.ciphertext, key.userId).viaFallback
    } catch {
      return false // Opens with neither secret: not something a rotation loses.
    }
  }).length
}

/** Says at boot when custodied keys still depend on `JWT_SECRET`. Never throws. */
export async function reportKeysSealedUnderJwtSecret(): Promise<void> {
  try {
    const count = await countKeysSealedUnderJwtSecret()
    if (count === 0) return
    logger.warn(
      { count, keyVaultSecretSet: !!getConfig().keyVault.secret },
      getConfig().keyVault.secret
        ? 'key_vault: custodied keys are still sealed under JWT_SECRET. Each is re-sealed under KEY_VAULT_SECRET the next time it is opened; rotating JWT_SECRET before that loses it.'
        : 'key_vault: custodied keys are sealed under JWT_SECRET. Set KEY_VAULT_SECRET before ever rotating JWT_SECRET, or they are lost.'
    )
  } catch (err) {
    logger.warn({ err }, 'key_vault.count_failed')
  }
}
