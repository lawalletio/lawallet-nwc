import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import type { Card } from '@/types/card'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { lockWalletForBinding } from '@/lib/wallet/primary-wallet'
import { idParam, claimActivationTokenSchema } from '@/lib/validation/schemas'
import { validateBody, validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { createNewUser } from '@/lib/user'
import { resolveAddressDomain } from '@/lib/public-url'
import {
  assertRecoveryClaimable,
  recoverAccountViaCard
} from '@/lib/account/recover'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import {
  deliverReservedSatsBonus,
  evaluateActivationBonuses,
  reserveActivationBonuses,
  resolveClaimWallet,
  type ClaimBonusesResponse
} from '@/lib/wallet/card-activation-onboarding'

/**
 * RECOVER branch of the claim: moves the card holder's whole account onto the
 * claimer (see `recoverAccountViaCard`). No activation bonuses and no wallet
 * re-binding — the cards keep the wallets they already had.
 */
async function claimRecovery(
  request: Request,
  params: { tokenId: string; claimerId: string; confirmMerge?: boolean }
) {
  const result = await recoverAccountViaCard(params)
  if (result.outcome === 'same-account') {
    return NextResponse.json({
      qrKind: 'ONE_TIME',
      purpose: 'RECOVER',
      outcome: 'same-account'
    })
  }

  const [domain, addressCount] = await Promise.all([
    resolveAddressDomain(request),
    prisma.lightningAddress.count({ where: { userId: params.claimerId } })
  ])
  const { summary } = result
  return NextResponse.json({
    qrKind: 'ONE_TIME',
    purpose: 'RECOVER',
    outcome: 'recovered',
    recovery: {
      lightningAddresses: summary.lightningAddresses.map(u => `${u}@${domain}`),
      primaryAddress: summary.primaryAddress
        ? `${summary.primaryAddress}@${domain}`
        : null,
      cards: summary.cards,
      remoteWallets: summary.remoteWallets,
      vouchers: summary.vouchers,
      mergedIntoExisting: result.mergedIntoExisting
    },
    needsLightningAddress: addressCount === 0
  })
}

/**
 * `POST /api/activation-tokens/[id]/claim` — claim a card via its activation QR.
 *
 * Any authenticated wallet user (NIP-98 or JWT) may claim. A brand-new pubkey is
 * upserted into a `User` on the spot (mirroring the legacy OTC activate flow),
 * which is how the wallet's "new user" path works — the client mints the nsec,
 * authenticates, and we materialise the account.
 *
 * Only `ONE_TIME` tokens exist this round: the claim **transfers** the card to
 * the claimer (`Card.userId`), binds a Remote Wallet to fund it, and **burns**
 * the token (`CLAIMED`). A second scan of a burned token returns 409.
 *
 * A `RECOVER`-purpose token instead hands over the holder's whole account —
 * see {@link claimRecovery}. When the claimer already has data the claim
 * needs `confirmMerge: true` (else 409 `RECOVERY_MERGE_REQUIRED`); the card's
 * own owner gets `outcome: 'same-account'` and the QR is revoked.
 */
export const POST = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    await checkRequestLimits(request, 'json')
    await rateLimit(request, RateLimitPresets.sensitive)

    const { pubkey } = await authenticate(request)
    if (!pubkey) throw new ValidationError('Public key is required')

    const { id } = validateParams(await params, idParam)
    const { remoteWalletId, confirmMerge } = await validateBody(
      request,
      claimActivationTokenSchema
    )

    const token = await prisma.cardActivationToken.findUnique({
      where: { id },
      select: {
        id: true,
        cardId: true,
        qrKind: true,
        purpose: true,
        status: true,
        expiresAt: true,
        card: { select: { blockedAt: true } }
      }
    })
    if (!token) throw new NotFoundError('Activation token not found')

    // Resolve the claimer (any linked pubkey maps to the owning account),
    // creating the account on first sight.
    const existing = await resolveAccountByPubkey(pubkey)

    if (token.purpose === 'RECOVER') {
      // The recovered account brings its own wallets, so a brand-new claimer
      // gets no courtesy one — check first that the recovery can go through,
      // or a failed claim would leave a wallet-less signup behind.
      if (!existing) await assertRecoveryClaimable(token.id)
      const claimer =
        existing ?? (await createNewUser(pubkey, { skipCourtesyWallet: true }))
      return claimRecovery(request, {
        tokenId: token.id,
        claimerId: claimer.id,
        confirmMerge
      })
    }

    const claimer = existing ?? (await createNewUser(pubkey))

    // Claimability checks (cheap, pre-transaction).
    if (token.card?.blockedAt) {
      throw new ConflictError(
        'This card has been blocked (reset keys exported) and can no longer be activated.'
      )
    }
    if (token.status === 'CLAIMED') throw new ConflictError('Already claimed')
    if (token.status !== 'PENDING') {
      throw new ConflictError('Activation token is no longer valid')
    }
    if (token.expiresAt && token.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('Activation token has expired')
    }
    // FOREVER tokens can't be minted yet; reject defensively.
    if (token.qrKind !== 'ONE_TIME') {
      throw new ValidationError('Unsupported activation token kind')
    }

    // Resolve which Remote Wallet funds the card. We only ever bind an ACTIVE
    // wallet: pay-time `resolveCardWallet` treats an explicit non-ACTIVE
    // binding as `unconfigured` and will NOT fall back to the owner's default,
    // so binding a disabled/revoked wallet would silently brick the card until
    // it's manually rebound. An explicit choice must belong to the claimer and
    // be ACTIVE; otherwise we pick their primary-address wallet, any ACTIVE
    // wallet, or mint an LNCurl wallet so a first-time claimer can tap the
    // card immediately.
    const nextWalletId = await resolveClaimWallet({
      userId: claimer.id,
      explicitWalletId: remoteWalletId
    })
    const eligibility = await evaluateActivationBonuses({
      userId: claimer.id,
      cardId: token.cardId
    })

    // Atomic transfer + burn. Scoping the token update to status=PENDING and
    // asserting a row changed closes the race where two wallets claim at once.
    const updated = await prisma.$transaction(async tx => {
      if (nextWalletId) await lockWalletForBinding(nextWalletId, tx)
      const burn = await tx.cardActivationToken.updateMany({
        where: { id: token.id, status: 'PENDING' },
        data: {
          status: 'CLAIMED',
          claimedAt: new Date(),
          claimedByUserId: claimer.id
        }
      })
      if (burn.count === 0) throw new ConflictError('Already claimed')

      // The MASTER designation never travels with the card. It's a trust
      // decision the *holder* makes about their own account, so a card
      // changing hands always lands as SIMPLE — the new holder can promote it
      // themselves. This also means assigning `userId` can never collide with
      // the `Card_userId_master_unique` partial index.
      const card = await tx.card.update({
        where: { id: token.cardId },
        data: {
          userId: claimer.id,
          remoteWalletId: nextWalletId,
          kind: 'SIMPLE'
        },
        select: {
          id: true,
          createdAt: true,
          title: true,
          lastUsedAt: true,
          username: true,
          remoteWalletId: true,
          kind: true,
          design: {
            select: {
              id: true,
              imageUrl: true,
              description: true,
              createdAt: true
            }
          },
          user: { select: { pubkey: true } }
        }
      })

      await reserveActivationBonuses(
        {
          userId: claimer.id,
          cardId: token.cardId,
          eligibility
        },
        tx
      )

      return card
    })

    const sats = eligibility.sats.eligible
      ? await deliverReservedSatsBonus({
          cardId: token.cardId,
          userWalletId: nextWalletId
        })
      : { granted: false as const }

    const bonuses: ClaimBonusesResponse = {
      freeLightningAddress: eligibility.freeLightningAddress,
      sats: {
        granted: sats.granted,
        amountSats: sats.amountSats
      }
    }

    eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })
    logActivity.fireAndForget({
      category: 'CARD',
      event: ActivityEvent.CARD_CLAIMED,
      message: `Card ${token.cardId} claimed via ONE_TIME activation`,
      userId: claimer.id,
      metadata: {
        cardId: token.cardId,
        remoteWalletId: nextWalletId,
        freeLightningAddress: bonuses.freeLightningAddress,
        satsGranted: bonuses.sats.granted,
        satsAmount: bonuses.sats.amountSats ?? null
      }
    })

    // Card preview for the confirmation screen — intentionally omits NTAG keys.
    const card: Card = {
      id: updated.id,
      design: updated.design,
      createdAt: updated.createdAt,
      title: updated.title || undefined,
      lastUsedAt: updated.lastUsedAt || undefined,
      pubkey: updated.user?.pubkey,
      username: updated.username || undefined,
      remoteWalletId: updated.remoteWalletId ?? null,
      kind: updated.kind
    }

    return NextResponse.json({
      qrKind: 'ONE_TIME',
      card,
      bonuses,
      needsLightningAddress: eligibility.needsLightningAddress
    })
  }
)
