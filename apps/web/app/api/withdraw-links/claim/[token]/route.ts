import { NextResponse } from 'next/server'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { resolveApiUrl } from '@/lib/public-url'
import { validateBody } from '@/lib/validation/middleware'
import { claimWithdrawLinkSchema } from '@/lib/validation/schemas'
import {
  assertClaimable,
  claimWithdrawLink,
  findLinkByToken
} from '@/lib/withdraw-links/claim'
import {
  invoiceFromAddress,
  invoiceFromOwnWallet
} from '@/lib/withdraw-links/destinations'
import { ClaimRejection } from '@/lib/withdraw-links/invoice'
import { requireAccountId } from '@/lib/withdraw-links/owner'
import { reconcileWithdrawLink } from '@/lib/withdraw-links/reconcile'
import { toPublicDto } from '@/lib/withdraw-links/status'
import { linkUrls } from '@/lib/withdraw-links/token'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ token: string }> }

function notFound(): ClaimRejection {
  return new ClaimRejection('NOT_FOUND', 'This withdraw link does not exist.')
}

/**
 * `GET /api/withdraw-links/claim/{token}` — what the landing shows: amount,
 * note, expiry and live status (a PENDING claim is reconciled, throttled).
 * Never claims, never pays, never reveals the owner or wallet.
 */
export const GET = withErrorHandling(async (request: Request, ctx: Ctx) => {
  await rateLimit(request, RateLimitPresets.withdrawLink)
  const { token } = await ctx.params
  const found = await findLinkByToken(token)
  if (!found) throw notFound()
  const link = await reconcileWithdrawLink(found)
  const { lnurl } = linkUrls(await resolveApiUrl(request), token)
  return NextResponse.json(toPublicDto(link, lnurl))
})

/**
 * `POST /api/withdraw-links/claim/{token}` — claim into an invoice, a
 * Lightning Address, or (signed in) one of the caller's own wallets. Every
 * method ends in the same single-use gate as the LUD-03 callback.
 * Responds `{status: 'PAID' | 'PENDING'}`; PENDING means the payment is on
 * its way and the landing should keep polling.
 */
export const POST = withErrorHandling(async (request: Request, ctx: Ctx) => {
  await rateLimit(request, RateLimitPresets.withdrawLinkClaim)
  await checkRequestLimits(request, 'json')
  const { token } = await ctx.params
  const body = await validateBody(request, claimWithdrawLinkSchema)
  const link = await findLinkByToken(token)
  if (!link) throw notFound()

  // Fail fast before any outbound LNURL request or invoice creation; the gate
  // inside claimWithdrawLink re-checks atomically. A repeat of a pasted
  // invoice skips this so it can still be answered from the row.
  if (body.method !== 'invoice') assertClaimable(link)

  const invoice =
    body.method === 'invoice'
      ? body.invoice
      : body.method === 'address'
        ? await invoiceFromAddress(link, body.address)
        : await invoiceFromOwnWallet(
            link,
            await requireAccountId(request),
            body.walletId
          )
  const status = await claimWithdrawLink(link, invoice)
  return NextResponse.json({ status })
})
