import { NextResponse } from 'next/server'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { prisma } from '@/lib/prisma'
import { resolveApiUrl } from '@/lib/public-url'
import { defineKeyset } from '@/lib/validation/keyset'
import { validateBody, validateQuery } from '@/lib/validation/middleware'
import {
  createWithdrawLinkSchema,
  pageQuerySchema
} from '@/lib/validation/schemas'
import { createWithdrawLink } from '@/lib/withdraw-links/manage'
import { requireUserId } from '@/lib/auth/account'
import { reconcilePending } from '@/lib/withdraw-links/reconcile'
import { toOwnerDto } from '@/lib/withdraw-links/status'
import { withErrorHandling } from '@/types/server/error-handler'
import type { Prisma } from '@/lib/generated/prisma'

export const dynamic = 'force-dynamic'

// `id` breaks ties so a page boundary never repeats or skips a row.
const keyset = defineKeyset('withdraw-links', [
  { field: 'createdAt', dir: 'desc', type: 'date' },
  { field: 'id', dir: 'desc', type: 'string' }
])

/**
 * `GET /api/withdraw-links` — the caller's links, newest first. Up to five
 * pending claims per request are reconciled (read-only, throttled) so the
 * list shows outcomes learned since. Share URLs are not included: fetch one
 * link for those.
 *
 * Without `limit` the newest 500 come back as an array (the original
 * contract). With `limit` it is one keyset page, `{ items, nextCursor }`, and
 * those claims are taken from that page only. A `cursor` without `limit`, or
 * one this list did not issue, is a 400.
 */
export const GET = withErrorHandling(async (request: Request) => {
  const userId = await requireUserId(request)
  const { limit, cursor } = validateQuery(request.url, pageQuerySchema)

  const page = keyset.page<Prisma.WithdrawLinkWhereInput>({ limit, cursor })

  const rows = await prisma.withdrawLink.findMany({
    // The cursor is only a position: it is ANDed with the owner filter, so
    // it can narrow the caller's own rows and never reach anybody else's.
    where: page.after ? { AND: [{ userId }, page.after] } : { userId },
    orderBy: page.orderBy,
    // Unpaged requests keep their cap of the newest 500.
    take: page.take ?? 500
  })
  // Cut the look-ahead row first: it is not on the page, so not reconciled.
  // The cursor comes from the rows as read, before a reconcile rewrites them.
  const { items: links, nextCursor } = limit
    ? keyset.cut(rows, limit)
    : { items: rows, nextCursor: null }
  const now = Date.now()
  const items = (await reconcilePending(links)).map(l => toOwnerDto(l, now))

  return NextResponse.json(limit ? { items, nextCursor } : items)
})

/**
 * `POST /api/withdraw-links` — create a fixed-sats link funded by one of the
 * caller's wallets. Moves no funds; returns the link with its share URLs.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await checkRequestLimits(request, 'json')
  const userId = await requireUserId(request)
  const input = await validateBody(request, createWithdrawLinkSchema)
  const link = await createWithdrawLink(
    userId,
    input,
    await resolveApiUrl(request)
  )
  return NextResponse.json(link, { status: 201 })
})
