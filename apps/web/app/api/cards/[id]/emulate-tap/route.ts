import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { lnurlwBase, signNtag424Tap } from '@/lib/ntag424'
import { resolveApiUrl } from '@/lib/public-url'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { resolveAccountId } from '@/lib/auth/account'
import { Permission, Role } from '@/lib/auth/permissions'
import {
  AuthorizationError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { idParam } from '@/lib/validation/schemas'
import { validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'

/**
 * `POST /api/cards/[id]/emulate-tap` — server-side SUN signing for the admin
 * card emulator.
 *
 * Signs the card's *next* tap (counter + 1) and returns only the public `p`/`c`
 * URL params — the NTAG424 keys never leave the server — plus `url`, the exact
 * `lnurlw://` URL a physical card would emit for that tap (same host as the
 * `lnurlw_base` written by `/write`). The emulator replays
 * the returned params through the normal `/scan` flow; that flow (not this
 * route) advances the stored counter when the SUN verifies.
 *
 * Gated to `CARDS_WRITE` to match the admin-only emulator. It exports no keys,
 * so it does NOT unpair the card.
 *
 * A signed tap is spending authority over the holder's wallet (`/scan/cb`) and
 * proof of possession for a RECOVER QR, so `CARDS_WRITE` alone signs nothing.
 * A card with a holder, or bound to somebody's wallet (which a tap would spend
 * from), can be signed for only by the one person who is both, or by an ADMIN
 * session — never by a delegated device token. A card nobody owns yet is
 * ADMIN-only too: its signed tap stays valid until the counter moves past it,
 * so it would still spend after somebody claims the card.
 */
export const POST = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    await checkRequestLimits(request, 'json')
    const auth = await authenticateWithPermission(
      request,
      Permission.CARDS_WRITE
    )
    const { id } = validateParams(await params, idParam)

    const card = await prisma.card.findUnique({
      where: { id },
      select: {
        userId: true,
        remoteWallet: { select: { userId: true } },
        ntag424: { select: { cid: true, k1: true, k2: true, ctr: true } }
      }
    })

    if (!card) {
      throw new NotFoundError('Card not found')
    }
    // Both, not whichever comes first: an OTC pairs the holder without touching
    // the bound wallet, so a card can be held by one person and spend from
    // another's wallet.
    const owners = [card.userId, card.remoteWallet?.userId].filter(Boolean)
    if (auth.deviceToken || auth.role !== Role.ADMIN) {
      const callerId = auth.deviceToken
        ? null
        : await resolveAccountId(auth.pubkey)
      if (!owners.length || owners.some(ownerId => ownerId !== callerId)) {
        throw new AuthorizationError(
          'Only the card owner or an admin can emulate a tap on this card'
        )
      }
    }
    if (!card.ntag424) {
      throw new ValidationError('Card does not have NTAG424 data')
    }

    const ctr = card.ntag424.ctr + 1
    const { p, c } = await signNtag424Tap(card.ntag424, ctr)
    const host = new URL(await resolveApiUrl(request)).host
    const url = `${lnurlwBase(id, host)}?p=${p}&c=${c}`

    return NextResponse.json({ p, c, ctr, url })
  }
)
