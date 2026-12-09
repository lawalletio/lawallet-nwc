import { NextResponse } from 'next/server'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateQuery } from '@/lib/validation/middleware'
import { usdtSwapQuoteQuerySchema } from '@/lib/validation/schemas'
import { quoteUsdtSwap } from '@/lib/integrations/swaps'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * GET /api/wallet/swaps/usdt/quote?amountArs=&network= — USDT Wapu would
 * take (fee included) to wire `amountArs` pesos from a deposit on `network`
 * (default polygon; Wapu's preview is the same on every network). 404 when
 * Wapu is off.
 */
export const GET = withErrorHandling(async (request: Request) => {
  await authenticate(request)
  await rateLimit(request, RateLimitPresets.auth)
  const { amountArs } = validateQuery(request.url, usdtSwapQuoteQuerySchema)
  const quote = await quoteUsdtSwap(amountArs)
  if (!quote) throw new NotFoundError('Wapu is not available')
  return NextResponse.json(quote)
})
