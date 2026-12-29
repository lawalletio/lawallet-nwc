import { NextResponse } from 'next/server'
import type { ZodType } from 'zod'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateBody } from '@/lib/validation/middleware'
import { getIntegrationConfig } from '@/lib/integrations/server'
import {
  FIXEDFLOAT_METHODS,
  callFixedFloat,
  isFixedFloatMethod
} from '@/lib/integrations/fixedfloat'

export const dynamic = 'force-dynamic'
export const revalidate = 0

type Ctx = { params: Promise<{ method: string }> }

/**
 * POST /api/wallet/convert/fixedfloat/[method] — signs a FixedFloat call with
 * the community's credentials, passes it on and returns FixedFloat's answer
 * unchanged. 404 for a method that is not listed or while the integration is
 * off.
 */
export const POST = withErrorHandling(async (request: Request, ctx: Ctx) => {
  await authenticate(request)
  await rateLimit(request, RateLimitPresets.fixedFloat)
  const { method } = await ctx.params
  if (!isFixedFloatMethod(method)) throw new NotFoundError('Unknown method')
  const cfg = await getIntegrationConfig('fixedfloat')
  if (!cfg.enabled || !cfg.configured) {
    throw new NotFoundError('FixedFloat is not available')
  }
  const body = await validateBody(
    request,
    FIXEDFLOAT_METHODS[method] as ZodType
  )
  return new NextResponse(
    await callFixedFloat(request, cfg.values, method, body),
    { headers: { 'Content-Type': 'application/json' } }
  )
})
