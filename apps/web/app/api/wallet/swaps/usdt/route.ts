import { NextResponse } from 'next/server'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateBody } from '@/lib/validation/middleware'
import { createUsdtSwapSchema } from '@/lib/validation/schemas'
import { createSwap, toSwapDto } from '@/lib/integrations/swaps'
import { ActivityEvent, logActivity } from '@/lib/activity-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * POST /api/wallet/swaps/usdt — place a USDT → ARS order with Wapu on an
 * EVM network. Returns the deposit address and exact USDT amount; Wapu
 * wires the pesos on its own once the deposit lands. The user polls
 * GET /api/wallet/swaps/[id] until it does.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await rateLimit(request, RateLimitPresets.sensitive)
  await checkRequestLimits(request, 'json')
  const { pubkey } = await authenticate(request)
  const account = await resolveAccountByPubkey(pubkey)
  if (!account) throw new NotFoundError('User not found')
  const body = await validateBody(request, createUsdtSwapSchema)
  const swap = await createSwap(account.id, { ...body, provider: 'wapu' })
  logActivity.fireAndForget({
    category: 'USER',
    event: ActivityEvent.USER_SWAP_CREATED,
    message: `USDT (${body.network}) cash-out of ARS ${body.amountArs} via wapu`,
    userId: account.id,
    metadata: {
      swapId: swap.id,
      provider: swap.provider,
      network: swap.network,
      amountUsdt: Number(swap.amountUsdt)
    }
  })
  return NextResponse.json(toSwapDto(swap), { status: 201 })
})
