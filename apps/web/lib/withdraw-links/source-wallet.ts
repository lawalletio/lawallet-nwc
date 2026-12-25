import type { RemoteWallet } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { driverForWallet, type RemoteWalletDriver } from '@/lib/wallet/drivers'
import { nwcWalletCanSend } from '@/lib/wallet/nwc-send-capability'

export interface SourceWallet {
  wallet: Pick<RemoteWallet, 'id' | 'type' | 'status'>
  driver: RemoteWalletDriver<unknown> & {
    lookupPayment: NonNullable<RemoteWalletDriver<unknown>['lookupPayment']>
  }
  config: unknown
}

/**
 * A wallet can fund withdraw links only if its driver can both pay and look a
 * payment up afterwards: without a lookup, a claim whose result we missed (a
 * timeout, a restart, a held HTLC) could never be resolved safely.
 */
export function canFundWithdrawLinks(
  driver: RemoteWalletDriver<unknown>
): driver is SourceWallet['driver'] {
  return typeof driver.lookupPayment === 'function'
}

/**
 * Resolves the paying wallet, or null when it can't do what is asked. Paying
 * (`requireSend`) needs an ACTIVE wallet, and a new claim passes the link's
 * owner as `ownerId`: a wallet that belongs to someone else by now pays
 * nothing. A lookup needs neither: a claim made while the wallet was ACTIVE
 * still has to be resolved after its owner disabled it or it was archived, or
 * the link would stay PENDING for good.
 */
export async function loadSourceWallet(
  walletId: string,
  options: { requireSend: boolean; ownerId?: string }
): Promise<SourceWallet | null> {
  const wallet = await prisma.remoteWallet.findUnique({
    where: { id: walletId },
    select: { id: true, userId: true, type: true, status: true, config: true }
  })
  if (!wallet) return null
  if (options.requireSend && wallet.status !== 'ACTIVE') return null
  if (options.ownerId && wallet.userId !== options.ownerId) return null
  try {
    const { driver, config } = driverForWallet(wallet)
    if (!canFundWithdrawLinks(driver)) return null
    if (
      options.requireSend &&
      wallet.type === 'NWC' &&
      !(await nwcWalletCanSend({
        walletId: wallet.id,
        userId: wallet.userId,
        config
      }))
    ) {
      return null
    }
    return { wallet, driver, config }
  } catch (err) {
    logger.warn({ err, walletId }, 'withdraw_link.source_wallet_unusable')
    return null
  }
}
