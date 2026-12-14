import { NextResponse } from 'next/server'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { resolveApiUrl } from '@/lib/public-url'
import { assertClaimable, findLinkByToken } from '@/lib/withdraw-links/claim'
import { ludError } from '@/lib/withdraw-links/lud'
import { reconcileWithdrawLink } from '@/lib/withdraw-links/reconcile'
import type { LUD03Request } from '@/types/lnurl'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

/**
 * `GET /api/withdraw-links/lnurl/{token}` — LUD-03 `withdrawRequest` for any
 * LNURL wallet. A fixed voucher: min = max = the link's amount. `k1` is the
 * bearer token itself, so the callback needs nothing else. CORS comes from
 * the API proxy. Reading this never claims or pays anything.
 */
export const GET = withErrorHandling(
  async (
    request: Request,
    { params }: { params: Promise<{ token: string }> }
  ) => {
    await rateLimit(request, RateLimitPresets.withdrawLink)
    const { token } = await params
    try {
      const found = await findLinkByToken(token)
      const link = found && (await reconcileWithdrawLink(found))
      assertClaimable(link)
      const msats = link.amountSats * 1000
      const origin = await resolveApiUrl(request)
      return NextResponse.json({
        tag: 'withdrawRequest',
        callback: `${origin}/api/withdraw-links/lnurl/cb`,
        k1: token,
        minWithdrawable: msats,
        maxWithdrawable: msats,
        defaultDescription: link.description ?? 'LaWallet withdraw link'
      } satisfies LUD03Request)
    } catch (err) {
      return ludError(err)
    }
  }
)
