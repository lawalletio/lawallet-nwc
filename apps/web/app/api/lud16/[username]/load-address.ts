import { prisma } from '@/lib/prisma'
import type { LightningAddressMode } from '@/lib/generated/prisma'
import type { RemoteWalletRef } from '@/lib/wallet/resolve-payment-route'

type BoundWallet = RemoteWalletRef & { id: string }

/** What the LUD-16 lookup and its callback read about an address. */
export interface Lud16Address {
  username: string
  mode: LightningAddressMode
  redirect: string | null
  isPrimary: boolean
  usdtPolygonAddress: string | null
  /** RemoteWallet bound directly to the address (CUSTOM_NWC). */
  remoteWallet: BoundWallet | null
  user: {
    id: string
    /** Drives the cached Nostr avatar in the payRequest metadata. */
    pubkey: string
    allowVouchers: boolean
  }
}

type Lud16AddressRow = Omit<Lud16Address, 'remoteWallet' | 'user'> & {
  userId: string
  pubkey: string
  allowVouchers: boolean
  walletId: string | null
  walletType: BoundWallet['type'] | null
  walletConfig: unknown
  walletStatus: BoundWallet['status'] | null
}

/**
 * The address, its bound wallet and its owner in one statement.
 *
 * Both routes sit on the payment path (a payer's wallet calls the lookup and
 * then the callback), and Prisma runs a nested `include` as one round-trip per
 * relation. Sharing this loader also keeps the metadata and the callback from
 * disagreeing about what an address routes to. Checked against the Prisma read
 * it replaces in `tests/database/lud16-address.postgres.test.ts`.
 */
export async function loadLud16Address(
  username: string
): Promise<Lud16Address | null> {
  const [row] = await prisma.$queryRaw<Lud16AddressRow[]>`
    SELECT
      la."username", la."mode"::text AS "mode", la."redirect", la."isPrimary",
      la."usdtPolygonAddress", la."userId",
      u."pubkey", u."allowVouchers",
      rw."id" AS "walletId", rw."type"::text AS "walletType",
      rw."config" AS "walletConfig", rw."status"::text AS "walletStatus"
    FROM "LightningAddress" AS la
    JOIN "User" AS u ON u."id" = la."userId"
    LEFT JOIN "RemoteWallet" AS rw ON rw."id" = la."remoteWalletId"
    WHERE la."username" = ${username}
  `
  if (!row) return null

  return {
    username: row.username,
    mode: row.mode,
    redirect: row.redirect,
    isPrimary: row.isPrimary,
    usdtPolygonAddress: row.usdtPolygonAddress,
    remoteWallet:
      row.walletId === null
        ? null
        : {
            id: row.walletId,
            type: row.walletType!,
            config: row.walletConfig,
            status: row.walletStatus!
          },
    user: {
      id: row.userId,
      pubkey: row.pubkey,
      allowVouchers: row.allowVouchers
    }
  }
}
