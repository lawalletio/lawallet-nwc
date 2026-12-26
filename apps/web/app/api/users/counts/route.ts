import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'
export const revalidate = 0

type CountRow = Record<'total' | 'admins' | 'withAddress' | 'withNwc', bigint>

/**
 * GET /api/users/counts
 *
 * The totals above the /admin/users table, so the page can read them without
 * loading every user. Same definitions as the list rows: "with NWC" ignores
 * revoked wallets.
 */
export const GET = withErrorHandling(async (request: Request) => {
  await authenticateWithPermission(request, Permission.USERS_READ)

  const [row] = await prisma.$queryRaw<CountRow[]>`
    SELECT count(*) AS "total",
           count(*) FILTER (WHERE u."role" = 'ADMIN') AS "admins",
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM "LightningAddress" a WHERE a."userId" = u."id"
           )) AS "withAddress",
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM "RemoteWallet" w
              WHERE w."userId" = u."id" AND w."status" <> 'REVOKED'
           )) AS "withNwc"
      FROM "User" u
  `

  return NextResponse.json({
    total: Number(row.total),
    admins: Number(row.admins),
    withAddress: Number(row.withAddress),
    withNwc: Number(row.withNwc)
  })
})
