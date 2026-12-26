import { validateQuery } from '@/lib/validation/middleware'
import { withdrawLinkCallbackQuerySchema } from '@/lib/validation/schemas'
import { claimWithdrawLink, findLinkByToken } from '@/lib/withdraw-links/claim'
import { limitClaimAttempts } from '@/lib/withdraw-links/claim-limit'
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
  // Read once: with `k1` repeated, the link that is claimed has to be the one
  // whose attempts were counted.
  const token = new URL(request.url).searchParams.get('k1') ?? ''
  await limitClaimAttempts(request, token)
  try {
    const { pr } = validateQuery(request.url, withdrawLinkCallbackQuerySchema)
    const link = await findLinkByToken(token)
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
