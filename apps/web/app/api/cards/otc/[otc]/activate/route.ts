import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { createNewUser } from '@/lib/user'
import { getSettings } from '@/lib/settings'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { otcParam } from '@/lib/validation/schemas'
import { validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { eventBus } from '@/lib/events/event-bus'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { ActivityEvent, logActivity } from '@/lib/activity-log'

export const POST = withErrorHandling(
  async (
    request: Request,
    { params }: { params: Promise<{ otc: string }> }
  ) => {
    await checkRequestLimits(request, 'json')
    // Apply strict rate limiting for card activation (sensitive operation)
    await rateLimit(request, RateLimitPresets.sensitive)

    const { pubkey } = await authenticate(request)
    const { otc } = validateParams(await params, otcParam)

    if (!pubkey) {
      throw new ValidationError('Public key is required')
    }

    // Before anything is created for the caller. A consumed code no longer
    // matches any card, so a replay lands here too.
    const card = await prisma.card.findFirst({ where: { otc } })
    if (!card) {
      throw new NotFoundError('Activation code not found or already used')
    }
    // A blocked card (reset keys exported) is decommissioned — it can't be
    // re-activated, only deleted.
    if (card.blockedAt !== null) {
      throw new ConflictError(
        'This card has been blocked and can no longer be activated.'
      )
    }

    // Check if an account already owns this pubkey (any linked identity).
    const account = await resolveAccountByPubkey(pubkey)
    const existingUser = account
      ? await prisma.user.findUnique({
          where: { id: account.id },
          include: {
            // Primary address (at most one) — see addresses_nwc_connection migration.
            lightningAddresses: { where: { isPrimary: true }, take: 1 }
          }
        })
      : null

    // An OTC never moves a card away from its owner — re-homing a paired
    // card goes through reset or an activation QR. Checked before an account
    // is created for a caller who would be refused anyway.
    if (card.userId && card.userId !== existingUser?.id) {
      throw new ConflictError('This card already belongs to another user.')
    }
    const user = existingUser || (await createNewUser(pubkey))
    // `kind: 'SIMPLE'` because the MASTER designation never travels with
    // the card — it's the holder's own decision about their account, so a
    // card changing hands always lands unpromoted.
    //
    // Conditional on the live row, and it burns the OTC in the same
    // statement: of two racing activations (or a replay) only one matches.
    const paired = await prisma.card.updateMany({
      where: {
        id: card.id,
        otc,
        blockedAt: null,
        OR: [{ userId: null }, { userId: user.id }]
      },
      data: { userId: user.id, kind: 'SIMPLE', otc: null }
    })
    if (paired.count === 0) {
      throw new ConflictError('This activation code was already used.')
    }
    logActivity.fireAndForget({
      category: 'CARD',
      event: ActivityEvent.CARD_PAIRED,
      message: `Card paired to user`,
      userId: user.id,
      metadata: { cardId: card.id, pubkey }
    })

    eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })

    const { domain } = await getSettings(['domain'])
    const primaryAddress = user.lightningAddresses[0]
    const lightningAddress = primaryAddress?.username
      ? `${primaryAddress.username}@${domain}`
      : null

    return NextResponse.json({
      userId: user.id,
      lightningAddress,
      nwcString: ''
    })
  }
)
