import { prisma } from '@/lib/prisma'
import type { LightningAddressMode, RemoteWallet } from '@/lib/generated/prisma'
import {
  toAccountTransferNotice,
  type AccountTransferNotice
} from '@/lib/account/recover'

/** The wallet columns `GET /api/users/me` reads. */
export type MeWallet = Pick<
  RemoteWallet,
  'id' | 'type' | 'status' | 'config' | 'custody' | 'updatedAt'
>

export interface MeAddress {
  username: string
  mode: LightningAddressMode
  redirect: string | null
  remoteWalletId: string | null
  remoteWallet: MeWallet | null
}

export interface Me {
  id: string
  currencyPrefs: unknown
  cardRecoveryEnabled: boolean
  cardBalanceShared: boolean
  /** The primary address (at most one) with the wallet it is bound to. */
  primaryAddress: MeAddress | null
  /** The open "your account was transferred" notice, if any. */
  transferNotice: AccountTransferNotice | null
}

type MeRow = Pick<
  Me,
  'id' | 'currencyPrefs' | 'cardRecoveryEnabled' | 'cardBalanceShared'
> & {
  username: string | null
  mode: LightningAddressMode | null
  redirect: string | null
  remoteWalletId: string | null
  walletId: string | null
  walletType: MeWallet['type'] | null
  walletStatus: MeWallet['status'] | null
  walletConfig: MeWallet['config'] | null
  walletCustody: MeWallet['custody'] | null
  walletUpdatedAt: Date | null
  noticeId: string | null
  noticeCreatedAt: Date | null
  noticeSummary: unknown
}

/**
 * Everything `GET /api/users/me` reads about an account, in one statement.
 *
 * Prisma runs a nested `include` as one round-trip per level, so the user, its
 * primary address, that address's wallet and the transfer notice were four
 * statements. The wallet polls this route, so they are joined here instead.
 * Checked against the Prisma reads it replaces in
 * `tests/database/users-me.postgres.test.ts`.
 */
export async function loadMe(userId: string): Promise<Me | null> {
  const [row] = await prisma.$queryRaw<MeRow[]>`
    SELECT
      u."id", u."currencyPrefs", u."cardRecoveryEnabled", u."cardBalanceShared",
      la."username", la."mode"::text AS "mode", la."redirect",
      la."remoteWalletId",
      rw."id" AS "walletId", rw."type"::text AS "walletType",
      rw."status"::text AS "walletStatus", rw."config" AS "walletConfig",
      rw."custody"::text AS "walletCustody", rw."updatedAt" AS "walletUpdatedAt",
      n."id" AS "noticeId", n."createdAt" AS "noticeCreatedAt",
      n."summary" AS "noticeSummary"
    FROM "User" AS u
    LEFT JOIN LATERAL (
      SELECT l."username", l."mode", l."redirect", l."remoteWalletId"
      FROM "LightningAddress" AS l
      WHERE l."userId" = u."id" AND l."isPrimary"
      LIMIT 1
    ) AS la ON TRUE
    LEFT JOIN "RemoteWallet" AS rw ON rw."id" = la."remoteWalletId"
    LEFT JOIN LATERAL (
      SELECT r."id", r."createdAt", r."summary"
      FROM "AccountRecovery" AS r
      WHERE r."fromUserId" = u."id" AND r."noticeDismissedAt" IS NULL
      ORDER BY r."createdAt" DESC
      LIMIT 1
    ) AS n ON TRUE
    WHERE u."id" = ${userId}
  `
  if (!row) return null

  return {
    id: row.id,
    currencyPrefs: row.currencyPrefs,
    cardRecoveryEnabled: row.cardRecoveryEnabled,
    cardBalanceShared: row.cardBalanceShared,
    primaryAddress:
      row.username === null
        ? null
        : {
            username: row.username,
            mode: row.mode!,
            redirect: row.redirect,
            remoteWalletId: row.remoteWalletId,
            remoteWallet:
              row.walletId === null
                ? null
                : {
                    id: row.walletId,
                    type: row.walletType!,
                    status: row.walletStatus!,
                    config: row.walletConfig!,
                    custody: row.walletCustody!,
                    updatedAt: row.walletUpdatedAt!
                  }
          },
    transferNotice:
      row.noticeId === null
        ? null
        : toAccountTransferNotice({
            id: row.noticeId,
            createdAt: row.noticeCreatedAt!,
            summary: row.noticeSummary
          })
  }
}
