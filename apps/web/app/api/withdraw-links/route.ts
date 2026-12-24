import { NextResponse } from 'next/server'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { prisma } from '@/lib/prisma'
import { resolveApiUrl } from '@/lib/public-url'
import { validateBody } from '@/lib/validation/middleware'
import { createWithdrawLinkSchema } from '@/lib/validation/schemas'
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
 */
export const GET = withErrorHandling(async (request: Request) => {
  const userId = await requireAccountId(request)
  const links = await prisma.withdrawLink.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 500
  })
  const now = Date.now()
  return NextResponse.json(
    (await reconcilePending(links)).map(l => toOwnerDto(l, now))
  )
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
