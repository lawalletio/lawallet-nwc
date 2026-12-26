import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { validateBody } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { setUsdtPolygonSchema } from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { ownedAddress } from '@/lib/wallet/bip353-routes'
import { parsePolygonAddress } from '@/lib/wallet/usdt-settlement'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ username: string }> }

/**
 * PUT / DELETE /api/wallet/addresses/[username]/usdt-polygon
 *
 * Sets or clears the Polygon address that receives USDT paid to this
 * lightning address. The LUD-16 payRequest advertises it as a UMA
 * `settlementOptions` entry (see lib/wallet/usdt-settlement.ts).
 */
async function save(
  address: Awaited<ReturnType<typeof ownedAddress>>,
  value: string | null
) {
  // Scoped to the owner checked above: if the username was deleted and
  // re-registered meanwhile, this write must not repoint the new owner's funds.
  const { count } = await prisma.lightningAddress.updateMany({
    where: { username: address.username, userId: address.userId },
    data: { usdtPolygonAddress: value }
  })
  if (count === 0) throw new NotFoundError('Address not found')
  eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
  logActivity.fireAndForget({
    category: 'ADDRESS',
    event: ActivityEvent.ADDRESS_UPDATED,
    message: value
      ? `USDT (Polygon) address set for ${address.username}`
      : `USDT (Polygon) address removed from ${address.username}`,
    userId: address.userId,
    metadata: { username: address.username, usdtPolygonAddress: value }
  })
  return NextResponse.json({
    username: address.username,
    usdtPolygonAddress: value
  })
}

export const PUT = withErrorHandling(async (request: Request, ctx: Ctx) => {
  await checkRequestLimits(request, 'json')
  const address = await ownedAddress(request, ctx)
  const body = await validateBody(request, setUsdtPolygonSchema)
  return save(address, parsePolygonAddress(body.address))
})

export const DELETE = withErrorHandling(async (request: Request, ctx: Ctx) =>
  save(await ownedAddress(request, ctx), null)
)
