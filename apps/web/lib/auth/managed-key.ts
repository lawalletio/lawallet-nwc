import { decryptNsec, encryptNsec, openNsec } from '@/lib/auth/key-vault'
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
      const resealed = encryptNsec(secretHex, userId)
      // It replaces the only copy of the key, so it must open first.
      if (decryptNsec(resealed, userId) !== secretHex) {
        throw new Error('The re-sealed key does not open to the same key')
      }
      // Guarded on the ciphertext just read. Of two requests re-sealing at
      // once one wins and the other changes nothing, and a key a merge moved
      // or replaced meanwhile is left alone.
      const { count } = await prisma.managedNostrKey.updateMany({
        where: { userId, ciphertext: Buffer.from(ciphertext) },
        data: { ciphertext: Buffer.from(resealed) }
      })
      if (count === 1) logger.info({ userId }, 'key_vault.resealed')
    } catch (err) {
      logger.warn({ err, userId }, 'key_vault.reseal_failed')
    }
  }
  return secretHex
}

/**
 * The custodied keys that depend on `JWT_SECRET` (all of them without
 * `KEY_VAULT_SECRET`, otherwise the ones not re-sealed yet), and apart from
 * them the ones no configured secret opens.
 */
export async function countManagedKeys(): Promise<{
  underJwtSecret: number
  unreadable: number
}> {
  // ponytail: reads every custodied key (about 80 bytes a row) because the
  // envelope does not say which secret sealed it. Add a marker column if this
  // table outgrows a boot-time scan.
  const keys = await prisma.managedNostrKey.findMany({
    select: { userId: true, ciphertext: true }
  })
  const hasVaultSecret = !!getConfig().keyVault.secret
  let underJwtSecret = 0
  let unreadable = 0
  for (const key of keys) {
    try {
      const { viaFallback } = openNsec(key.ciphertext, key.userId)
      if (viaFallback || !hasVaultSecret) underJwtSecret++
    } catch {
      unreadable++
    }
  }
  return { underJwtSecret, unreadable }
}

/**
 * Says at boot whether custodied keys still depend on `JWT_SECRET`, and when
 * some cannot be opened at all. Never throws.
 */
export async function reportManagedKeys(): Promise<void> {
  try {
    const { underJwtSecret, unreadable } = await countManagedKeys()
    const keyVaultSecretSet = !!getConfig().keyVault.secret
    if (underJwtSecret > 0) {
      logger.warn(
        { count: underJwtSecret, keyVaultSecretSet },
        keyVaultSecretSet
          ? 'key_vault: custodied keys are still sealed under JWT_SECRET. Each is re-sealed under KEY_VAULT_SECRET the next time it is opened; changing JWT_SECRET before that loses it.'
          : 'key_vault: custodied keys are sealed under JWT_SECRET. Set KEY_VAULT_SECRET before ever changing JWT_SECRET, or they are lost.'
      )
    }
    if (keyVaultSecretSet && underJwtSecret + unreadable === 0) {
      logger.info('key_vault: no custodied key depends on JWT_SECRET')
    }
    if (unreadable > 0) {
      logger.warn(
        { count: unreadable, keyVaultSecretSet },
        'key_vault: custodied keys open with neither KEY_VAULT_SECRET nor JWT_SECRET. One of them was changed or removed, or is wrong on this instance: put the earlier value back.'
      )
    }
  } catch (err) {
    logger.warn({ err }, 'key_vault.count_failed')
  }
}
