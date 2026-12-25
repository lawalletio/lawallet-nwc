import type { Prisma } from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import { getSettings } from '@/lib/settings'
import { logger } from '@/lib/logger'
import { createLncurlRemoteWallet } from '@/lib/wallet/lncurl-wallet'
import {
  findInitialPrimaryWalletCandidate,
  getPrimaryRemoteWalletForUser
} from '@/lib/wallet/primary-wallet'
import { driverForWallet } from '@/lib/wallet/drivers'
import { preFlightRejectionCode } from '@/lib/wallet/payment-outcome'
import { ValidationError } from '@/types/server/errors'

type PrismaLike = typeof prisma | Prisma.TransactionClient

export const CARD_FREE_LN_SETTING = 'card_free_ln_enabled'
export const CARD_SATS_ENABLED_SETTING = 'card_sats_bonus_enabled'
export const CARD_SATS_AMOUNT_SETTING = 'card_sats_bonus_amount'
export const CARD_SATS_WALLET_SETTING = 'card_sats_bonus_wallet_id'

export interface ActivationBonusEligibility {
  freeLightningAddress: boolean
  needsLightningAddress: boolean
  sats: {
    eligible: boolean
    amountSats?: number
    sourceWalletId?: string
  }
}

export interface ClaimBonusesResponse {
  freeLightningAddress: boolean
  sats: { granted: boolean; amountSats?: number }
}

/**
 * Resolve the RemoteWallet that will fund the newly claimed card.
 *
 * Explicit choice wins (must be the claimer's ACTIVE wallet). Otherwise
 * prefer the wallet bound to the primary Lightning Address, then any
 * ACTIVE wallet, then a freshly minted LNCurl wallet. Failures to mint
 * are swallowed so claim still succeeds — the card stays unbound.
 */
export async function resolveClaimWallet(input: {
  userId: string
  explicitWalletId?: string | null
}): Promise<string | null> {
  if (input.explicitWalletId) {
    const wallet = await prisma.remoteWallet.findUnique({
      where: { id: input.explicitWalletId },
      select: { id: true, userId: true, status: true }
    })
    if (
      !wallet ||
      wallet.userId !== input.userId ||
      wallet.status !== 'ACTIVE'
    ) {
      throw new ValidationError('Unknown or inactive wallet')
    }
    return wallet.id
  }

  const primary = await getPrimaryRemoteWalletForUser(input.userId)
  if (primary?.status === 'ACTIVE') return primary.id

  const candidate = await findInitialPrimaryWalletCandidate(input.userId)
  if (candidate) return candidate.id

  try {
    const created = await createLncurlRemoteWallet({ userId: input.userId })
    return created.id
  } catch (err) {
    logger.error(
      { userId: input.userId, err: String(err) },
      'LNCurl auto-create failed during card activation'
    )
    return null
  }
}

/**
 * Decide which first-activation bonuses this claim may reserve.
 *
 * Free Lightning Address (default ON): the claimer has no Lightning Address
 * and has never used this bonus. The plastic's own history does not matter —
 * a brand-new account activating a card that was claimed before still gets
 * one free address. Paid registration does not apply to that address.
 *
 * Sats bonus (default OFF): enabled + amount + ACTIVE treasury wallet, and
 * this card has no REDEEMED SATS grant. A leftover RESERVED grant is a
 * retry, not a new bonus.
 */
export async function evaluateActivationBonuses(
  input: { userId: string; cardId: string },
  client: PrismaLike = prisma
): Promise<ActivationBonusEligibility> {
  const settings = await getSettings([
    CARD_FREE_LN_SETTING,
    CARD_SATS_ENABLED_SETTING,
    CARD_SATS_AMOUNT_SETTING,
    CARD_SATS_WALLET_SETTING
  ])

  const existingAddress = await client.lightningAddress.findFirst({
    where: { userId: input.userId },
    select: { username: true }
  })
  const needsLightningAddress = !existingAddress

  const userFreeGrant = await client.cardActivationBonus.findFirst({
    where: { userId: input.userId, kind: 'FREE_ADDRESS' },
    select: { id: true }
  })

  const freeEnabled = settings[CARD_FREE_LN_SETTING] !== 'false'
  const freeLightningAddress =
    freeEnabled && !userFreeGrant && needsLightningAddress

  const satsEnabled = settings[CARD_SATS_ENABLED_SETTING] === 'true'
  const amountSats = Number.parseInt(
    settings[CARD_SATS_AMOUNT_SETTING] ?? '',
    10
  )
  const sourceWalletId = settings[CARD_SATS_WALLET_SETTING]?.trim() || ''

  let satsEligible = false
  if (satsEnabled && amountSats > 0 && sourceWalletId) {
    const existingSats = await client.cardActivationBonus.findUnique({
      where: {
        cardId_kind: { cardId: input.cardId, kind: 'SATS' }
      },
      select: { id: true, status: true }
    })
    if (!existingSats || existingSats.status === 'RESERVED') {
      const treasury = await client.remoteWallet.findUnique({
        where: { id: sourceWalletId },
        select: { id: true, status: true }
      })
      satsEligible = treasury?.status === 'ACTIVE'
    }
  }

  return {
    freeLightningAddress,
    needsLightningAddress,
    sats: {
      eligible: satsEligible,
      amountSats: satsEligible ? amountSats : undefined,
      sourceWalletId: satsEligible ? sourceWalletId : undefined
    }
  }
}

/** Persist reserved grants inside the claim transaction. */
export async function reserveActivationBonuses(
  input: {
    userId: string
    cardId: string
    eligibility: ActivationBonusEligibility
  },
  client: PrismaLike
): Promise<void> {
  if (input.eligibility.freeLightningAddress) {
    // One FREE_ADDRESS row per card. A previous holder may already own it;
    // skip the insert rather than failing the claim. The address route still
    // waives payment from the account's own state.
    const existing = await client.cardActivationBonus.findUnique({
      where: {
        cardId_kind: { cardId: input.cardId, kind: 'FREE_ADDRESS' }
      },
      select: { id: true, userId: true }
    })
    if (!existing) {
      await client.cardActivationBonus.create({
        data: {
          cardId: input.cardId,
          userId: input.userId,
          kind: 'FREE_ADDRESS',
          status: 'RESERVED'
        }
      })
    } else if (existing.userId !== input.userId) {
      logger.info(
        { cardId: input.cardId, userId: input.userId },
        'Free address bonus already recorded for this card; account entitlement still applies'
      )
    }
  }

  if (input.eligibility.sats.eligible) {
    await client.cardActivationBonus.upsert({
      where: {
        cardId_kind: { cardId: input.cardId, kind: 'SATS' }
      },
      create: {
        cardId: input.cardId,
        userId: input.userId,
        kind: 'SATS',
        status: 'RESERVED',
        amountSats: input.eligibility.sats.amountSats,
        sourceWalletId: input.eligibility.sats.sourceWalletId
      },
      update: {}
    })
  }
}

/**
 * Pay a reserved SATS grant from the admin treasury into `userWalletId`.
 *
 * The grant is claimed (RESERVED → REDEEMED) before the payment, so two
 * activations of the same card cannot both pay. It goes back to RESERVED, for
 * a later activation to retry, only when nothing can have left the treasury:
 * the failure came before the payment, or the wallet refused it pre-flight or
 * could not be reached.
 * A timeout or any other payment error leaves it REDEEMED — the payment may
 * still settle, and losing a bonus is better than paying it twice.
 * Never throws — claim must succeed.
 */
export async function deliverReservedSatsBonus(input: {
  cardId: string
  userWalletId: string | null
}): Promise<{ granted: boolean; amountSats?: number }> {
  const grant = await prisma.cardActivationBonus.findUnique({
    where: { cardId_kind: { cardId: input.cardId, kind: 'SATS' } }
  })
  if (!grant || grant.status === 'REDEEMED') {
    return { granted: false }
  }
  if (
    !input.userWalletId ||
    !grant.amountSats ||
    grant.amountSats <= 0 ||
    !grant.sourceWalletId
  ) {
    return { granted: false, amountSats: grant.amountSats ?? undefined }
  }

  let claimed = false
  let paymentHash: string | undefined
  try {
    const [userWallet, treasury] = await Promise.all([
      prisma.remoteWallet.findUnique({
        where: { id: input.userWalletId }
      }),
      prisma.remoteWallet.findUnique({
        where: { id: grant.sourceWalletId }
      })
    ])
    if (!userWallet || userWallet.status !== 'ACTIVE') {
      throw new Error('User wallet missing or inactive')
    }
    if (!treasury || treasury.status !== 'ACTIVE') {
      throw new Error('Treasury wallet missing or inactive')
    }

    const dest = driverForWallet(userWallet)
    const invoice = await dest.driver.makeInvoice(dest.config, {
      amountSats: grant.amountSats,
      description: 'Card activation bonus'
    })
    const source = driverForWallet(treasury)
    // Claimed last, right before the money moves: a crash while the invoice
    // is being made must leave the grant RESERVED, not spent with nothing sent.
    // Of two concurrent deliveries only one matches, so the grant is paid once.
    // In a transaction, a write we stop waiting for (pg's `query_timeout`) rolls
    // back; on its own it could still commit, and the bonus would be lost.
    const claim = await prisma.$transaction(tx =>
      tx.cardActivationBonus.updateMany({
        where: { id: grant.id, status: 'RESERVED' },
        data: { status: 'REDEEMED' }
      })
    )
    claimed = claim.count === 1
    if (!claimed) return { granted: false }
    paymentHash = invoice.paymentHash
    await source.driver.payInvoice(source.config, { bolt11: invoice.bolt11 })

    return { granted: true, amountSats: grant.amountSats }
  } catch (err) {
    const context = {
      cardId: input.cardId,
      userWalletId: input.userWalletId,
      sourceWalletId: grant.sourceWalletId,
      amountSats: grant.amountSats,
      paymentHash,
      err: String(err)
    }
    if (claimed && preFlightRejectionCode(err) === null) {
      logger.error(
        context,
        'Card activation sats bonus outcome unknown; grant left REDEEMED, reconcile against the treasury wallet'
      )
    } else {
      logger.error(context, 'Card activation sats bonus payment failed')
      if (claimed) {
        await prisma.cardActivationBonus
          .updateMany({
            where: { id: grant.id, status: 'REDEEMED' },
            data: { status: 'RESERVED' }
          })
          .catch(releaseErr =>
            logger.error(
              { cardId: input.cardId, err: String(releaseErr) },
              'Card activation sats bonus could not be released for retry'
            )
          )
      }
    }
    return { granted: false, amountSats: grant.amountSats }
  }
}

/**
 * A cardholder who has never had a Lightning Address may register their first
 * one for free, once. This does not depend on a RESERVED bonus row: claiming
 * a card that was activated before leaves no new row (the card already has
 * one), and paid registration would otherwise invoice a brand-new account.
 *
 * Turned off only when an operator explicitly sets `card_free_ln_enabled` to
 * `false`. Missing setting stays on.
 */
export async function owesFreeFirstAddress(
  userId: string,
  client: PrismaLike = prisma
): Promise<boolean> {
  const settings = await getSettings([CARD_FREE_LN_SETTING])
  if (settings[CARD_FREE_LN_SETTING] === 'false') return false

  const [address, redeemed, card] = await Promise.all([
    client.lightningAddress.findFirst({
      where: { userId },
      select: { username: true }
    }),
    client.cardActivationBonus.findFirst({
      where: { userId, kind: 'FREE_ADDRESS', status: 'REDEEMED' },
      select: { id: true }
    }),
    client.card.findFirst({
      where: { userId },
      select: { id: true }
    })
  ])
  return !address && !redeemed && !!card
}

export async function hasReservedFreeAddress(
  userId: string,
  client: PrismaLike = prisma
): Promise<boolean> {
  const grant = await client.cardActivationBonus.findFirst({
    where: { userId, kind: 'FREE_ADDRESS', status: 'RESERVED' },
    select: { id: true }
  })
  return !!grant
}

/** Mark the caller's reserved FREE_ADDRESS grant as used. */
export async function redeemFreeAddressReservation(
  userId: string
): Promise<boolean> {
  const grant = await prisma.cardActivationBonus.findFirst({
    where: { userId, kind: 'FREE_ADDRESS', status: 'RESERVED' },
    select: { id: true }
  })
  if (grant) {
    await prisma.cardActivationBonus.update({
      where: { id: grant.id },
      data: { status: 'REDEEMED' }
    })
    return true
  }

  // The claim could not reserve a row (this card already recorded the bonus
  // for someone else). Stamp REDEEMED on one of the caller's cards when that
  // card has no row yet, so deleting the address cannot mint another free one.
  const card = await prisma.card.findFirst({
    where: { userId },
    select: { id: true }
  })
  if (!card) return false
  const taken = await prisma.cardActivationBonus.findUnique({
    where: { cardId_kind: { cardId: card.id, kind: 'FREE_ADDRESS' } },
    select: { id: true, userId: true }
  })
  if (taken) return taken.userId === userId
  await prisma.cardActivationBonus.create({
    data: {
      cardId: card.id,
      userId,
      kind: 'FREE_ADDRESS',
      status: 'REDEEMED'
    }
  })
  return true
}
