import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { requireUserId } from '@/lib/auth/account'
import { validateQuery } from '@/lib/validation/middleware'
import { voucherListQuerySchema } from '@/lib/validation/schemas'
import { defineKeyset } from '@/lib/validation/keyset'
import { toVoucherDto, voucherSelect } from '@/lib/vouchers/dto'
import type { Prisma } from '@/lib/generated/prisma'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// `id` breaks ties so a page boundary never repeats or skips a row.
const keyset = defineKeyset('vouchers', [
  { field: 'createdAt', dir: 'desc', type: 'date' },
  { field: 'id', dir: 'desc', type: 'string' }
])

/**
 * GET /api/wallet/vouchers
 *
 * The authenticated caller's own voucher stash. Owner-scoped, so any role can
 * call it — the `/admin/vouchers` page a plain USER sees reads this, the same
 * way `/admin/addresses` reads `/api/wallet/addresses`.
 *
 * Without `limit` the whole stash comes back as an array (the original
 * contract). With `limit` it is one keyset page, `{ items, nextCursor }`; a
 * `cursor` without `limit`, or one this list did not issue, is a 400.
 */
export const GET = withErrorHandling(async (request: Request) => {
  const userId = await requireUserId(request)

  const { status, limit, cursor } = validateQuery(
    request.url,
    voucherListQuerySchema
  )

  const page = keyset.page<Prisma.VoucherWhereInput>({ limit, cursor })
  // The cursor is only a position: it is ANDed with the owner filter, so it
  // can narrow the caller's own rows and never reach anybody else's.
  const own: Prisma.VoucherWhereInput = {
    userId,
    ...(status ? { status } : {})
  }

  const rows = await prisma.voucher.findMany({
    where: page.after ? { AND: [own, page.after] } : own,
    select: voucherSelect,
    orderBy: page.orderBy,
    take: page.take
  })
  if (!limit) return NextResponse.json(rows.map(toVoucherDto))

  const { items, nextCursor } = keyset.cut(rows, limit)
  return NextResponse.json({ items: items.map(toVoucherDto), nextCursor })
})
