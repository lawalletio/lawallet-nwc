import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { validateQuery } from '@/lib/validation/middleware'
import { listPageQuerySchema } from '@/lib/validation/schemas'
import { defineKeyset, escapeLike } from '@/lib/validation/keyset'
import type { Prisma } from '@/lib/generated/prisma'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// `id` breaks ties so a page boundary never repeats or skips a row.
const keyset = defineKeyset('users', [
  { field: 'createdAt', dir: 'desc', type: 'date' },
  { field: 'id', dir: 'desc', type: 'string' }
])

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
 * `{ items, nextCursor }`; `q` searches pubkey and primary address, literally.
 */
export const GET = withErrorHandling(async (request: Request) => {
  await authenticateWithPermission(request, Permission.USERS_READ)

  const { limit, cursor, q } = validateQuery(request.url, listPageQuerySchema)

  const page = keyset.page<Prisma.UserWhereInput>({ limit, cursor })
  const contains = q && escapeLike(q)
  const search: Prisma.UserWhereInput = contains
    ? {
        OR: [
          { pubkey: { contains, mode: 'insensitive' } },
          {
            lightningAddresses: {
              some: {
                isPrimary: true,
                username: { contains, mode: 'insensitive' }
              }
            }
          }
        ]
      }
    : {}

  const users = await prisma.user.findMany({
    where: page.after ? { AND: [search, page.after] } : search,
    orderBy: page.orderBy,
    take: page.take,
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

  const transform = (user: (typeof users)[number]) => ({
    id: user.id,
    pubkey: user.pubkey,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
    primaryAddress: user.lightningAddresses[0]?.username ?? null,
    addressCount: user._count.lightningAddresses,
    hasNwc: user._count.remoteWallets > 0
  })

  if (!limit) return NextResponse.json(users.map(transform))

  const { items, nextCursor } = keyset.cut(users, limit)
  return NextResponse.json({ items: items.map(transform), nextCursor })
})
