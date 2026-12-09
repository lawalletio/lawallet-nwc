import { NextResponse } from 'next/server'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateBody } from '@/lib/validation/middleware'
import { createOnchainSwapSchema } from '@/lib/validation/schemas'
import { createSwap, toSwapDto } from '@/lib/integrations/swaps'
import { ActivityEvent, logActivity } from '@/lib/activity-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * POST /api/wallet/swaps/onchain — place an on-chain BTC → ARS order with
 * Bull Bitcoin. Returns the deposit address (and BIP21 URI, with a payjoin
 * endpoint when Bull Bitcoin offers one); the user sends from any on-chain
 * wallet and polls GET /api/wallet/swaps/[id] until the pesos land.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await rateLimit(request, RateLimitPresets.sensitive)
  await checkRequestLimits(request, 'json')
  const { pubkey } = await authenticate(request)
  const account = await resolveAccountByPubkey(pubkey)
  if (!account) throw new NotFoundError('User not found')
  const body = await validateBody(request, createOnchainSwapSchema)
  const swap = await createSwap(account.id, {
    ...body,
    provider: 'bullbitcoin',
    network: 'bitcoin'
  })
  logActivity.fireAndForget({
    category: 'USER',
    event: ActivityEvent.USER_SWAP_CREATED,
    message: `On-chain cash-out of ARS ${body.amountArs} via bullbitcoin`,
    userId: account.id,
    metadata: {
      swapId: swap.id,
      provider: swap.provider,
      network: swap.network,
      amountSats: swap.amountSats
    }
  })
  return NextResponse.json(toSwapDto(swap), { status: 201 })
})
