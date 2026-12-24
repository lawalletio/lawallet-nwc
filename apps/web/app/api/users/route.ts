import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { validateQuery } from '@/lib/validation/middleware'
import { listPageQuerySchema } from '@/lib/validation/schemas'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * GET /api/users
 *
 * Admin list (gated by USERS_READ): one row per User. Returns the core
 * identity fields plus a summary of the user's primary lightning address
 * and total address count, so the /admin/users table can render without
 * a second per-row fetch.
 *
 * Without `limit` the whole list comes back as an array (the original
 * contract, kept for existing clients). With `limit` it is one keyset page,
 * `{ items, nextCursor }`; `q` searches pubkey and primary address.
 */
export const GET = withErrorHandling(async (request: Request) => {
  await authenticateWithPermission(request, Permission.USERS_READ)

  const { limit, cursor, q } = validateQuery(request.url, listPageQuerySchema)

  const users = await prisma.user.findMany({
    where: q
      ? {
          OR: [
            { pubkey: { contains: q, mode: 'insensitive' } },
            {
              lightningAddresses: {
                some: {
                  isPrimary: true,
                  username: { contains: q, mode: 'insensitive' }
                }
              }
            }
          ]
        }
      : undefined,
    // `id` breaks ties so a page boundary never repeats or skips a row.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(limit ? { take: limit + 1 } : {}),
    ...(limit && cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      pubkey: true,
      role: true,
      createdAt: true,
      lightningAddresses: {
        where: { isPrimary: true },
        take: 1,
        select: { username: true }
      },
      _count: {
        // Count only usable wallets so a fully-revoked user reads as "no NWC".
        select: {
          lightningAddresses: true,
          remoteWallets: { where: { status: { not: 'REVOKED' } } }
        }
      }
    }
  })

  const transformed = users.map(user => ({
    id: user.id,
    pubkey: user.pubkey,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
    primaryAddress: user.lightningAddresses[0]?.username ?? null,
    addressCount: user._count.lightningAddresses,
    hasNwc: user._count.remoteWallets > 0
  }))

  if (!limit) return NextResponse.json(transformed)

  const items = transformed.slice(0, limit)
  return NextResponse.json({
    items,
    nextCursor: transformed.length > limit ? items[items.length - 1].id : null
  })
})
