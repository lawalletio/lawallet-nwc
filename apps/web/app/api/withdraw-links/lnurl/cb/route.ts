import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateQuery } from '@/lib/validation/middleware'
import { withdrawLinkCallbackQuerySchema } from '@/lib/validation/schemas'
import { claimWithdrawLink, findLinkByToken } from '@/lib/withdraw-links/claim'
import { ClaimRejection } from '@/lib/withdraw-links/invoice'
import { ludError, ludOk } from '@/lib/withdraw-links/lud'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

/**
 * `GET /api/withdraw-links/lnurl/cb?k1=<token>&pr=<invoice>` — LUD-03
 * callback. Answers OK once the claim won the gate, whether the payment has
 * already settled or is still in flight (LUD-03: OK means "accepted").
 * Retrying with the same invoice is idempotent and never pays twice.
 */
export const GET = withErrorHandling(async (request: Request) => {
  await rateLimit(request, RateLimitPresets.withdrawLinkClaim)
  try {
    const { k1, pr } = validateQuery(
      request.url,
      withdrawLinkCallbackQuerySchema
    )
    const link = await findLinkByToken(k1)
    if (!link) {
      throw new ClaimRejection(
        'NOT_FOUND',
        'This withdraw link does not exist.'
      )
    }
    await claimWithdrawLink(link, pr)
    return ludOk()
  } catch (err) {
    return ludError(err)
  }
})
