import { NextResponse } from 'next/server'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { prisma } from '@/lib/prisma'
import { resolveApiUrl } from '@/lib/public-url'
import { validateBody, validateQuery } from '@/lib/validation/middleware'
import {
  createWithdrawLinkSchema,
  pageQuerySchema
} from '@/lib/validation/schemas'
import { createWithdrawLink } from '@/lib/withdraw-links/manage'
import { requireAccountId } from '@/lib/withdraw-links/owner'
import { reconcilePending } from '@/lib/withdraw-links/reconcile'
import { toOwnerDto } from '@/lib/withdraw-links/status'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

/**
 * `GET /api/withdraw-links` — the caller's links, newest first. PENDING
 * claims are reconciled (read-only, throttled) so the list shows outcomes
 * learned since. Share URLs are not included: fetch one link for those.
 *
 * Without `limit` the newest 500 come back as an array (the original
 * contract). With `limit` it is one keyset page, `{ items, nextCursor }`, and
 * only that page's PENDING claims are reconciled.
 */
export const GET = withErrorHandling(async (request: Request) => {
  const userId = await requireAccountId(request)
  const { limit, cursor } = validateQuery(request.url, pageQuerySchema)

  const rows = await prisma.withdrawLink.findMany({
    where: { userId },
    // `id` breaks ties so a page boundary never repeats or skips a row.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit ? limit + 1 : 500,
    ...(limit && cursor ? { cursor: { id: cursor, userId }, skip: 1 } : {})
  })
  // Cut the look-ahead row first: it is not on the page, so not reconciled.
  const links = limit ? rows.slice(0, limit) : rows
  const now = Date.now()
  const items = (await reconcilePending(links)).map(l => toOwnerDto(l, now))
  if (!limit) return NextResponse.json(items)

  return NextResponse.json({
    items,
    nextCursor: rows.length > limit ? links[links.length - 1].id : null
  })
})

/**
 * `POST /api/withdraw-links` — create a fixed-sats link funded by one of the
 * caller's wallets. Moves no funds; returns the link with its share URLs.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await checkRequestLimits(request, 'json')
  const userId = await requireAccountId(request)
  const input = await validateBody(request, createWithdrawLinkSchema)
  const link = await createWithdrawLink(
    userId,
    input,
    await resolveApiUrl(request)
  )
  return NextResponse.json(link, { status: 201 })
})
