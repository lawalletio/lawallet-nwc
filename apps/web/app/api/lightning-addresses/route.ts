import { NextResponse } from 'next/server'
import {
  createAddressProtocolContext,
  resolveAddressProtocols
} from '@/lib/wallet/address-protocols'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { createNewUser } from '@/lib/user'
import { validateBody, validateQuery } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import {
  listPageQuerySchema,
  provisionLightningAddressSchema
} from '@/lib/validation/schemas'
import { createLightningAddressForUser } from '@/lib/wallet/create-address'
import { deriveEffectiveNwcMode } from '@/lib/wallet/wallet-address-dto'
import { defineKeyset, escapeLike } from '@/lib/validation/keyset'
import { normalizeNostrPubkey } from '@/lib/nostr/profile'
import type { Prisma } from '@/lib/generated/prisma'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// `isPrimary` can change between two requests, so the cursor carries it:
// the next page is the rows after the position, wherever its row went.
// `username` breaks ties so a page boundary never repeats or skips a row.
const keyset = defineKeyset('addresses', [
  { field: 'isPrimary', dir: 'desc', type: 'boolean' },
  { field: 'createdAt', dir: 'desc', type: 'date' },
  { field: 'username', dir: 'desc', type: 'string' }
])

/**
 * The list's search, literal. It also takes back what the admin list shows
 * and copies: `name@domain` searches the username by `name` (the domain is
 * this instance's own), and a whole `npub1…` searches the pubkey by its hex.
 */
function searchFilter(q?: string): Prisma.LightningAddressWhereInput {
  if (!q) return {}
  const username = (text: string): Prisma.LightningAddressWhereInput => ({
    username: { contains: escapeLike(text), mode: 'insensitive' }
  })
  const pubkey = (text: string): Prisma.LightningAddressWhereInput => ({
    user: { pubkey: { contains: escapeLike(text), mode: 'insensitive' } }
  })

  // No username holds an `@`: with nothing before it, `q` matches nothing.
  const name = q.includes('@') && q.split('@')[0]
  if (name) return username(name)
  // An `npub1…` that does not decode is plain text like any other.
  const npub = q.startsWith('npub1') ? normalizeNostrPubkey(q) : null
  if (npub) return pubkey(npub.pubkey)
  return { OR: [username(q), pubkey(q)] }
}

/**
 * GET /api/lightning-addresses
 *
 * Global admin list (gated by ADDRESSES_READ): one row per LightningAddress
 * across all users. Each row carries the per-address fields plus the
 * effective `nwcMode` (derived from the bound or default RemoteWallet) so
 * the admin UI doesn't have to re-derive it.
 *
 * Without `limit` the whole list comes back as an array (the original
 * contract, kept for existing clients). With `limit` it is one keyset page,
 * `{ items, nextCursor }`; `q` searches the username and the owner's pubkey
 * (see `searchFilter`).
 */
export const GET = withErrorHandling(async (request: Request) => {
  await authenticateWithPermission(request, Permission.ADDRESSES_READ)

  const { limit, cursor, q } = validateQuery(request.url, listPageQuerySchema)

  const page = keyset.page<Prisma.LightningAddressWhereInput>({ limit, cursor })
  const search = searchFilter(q)

  const rows = await prisma.lightningAddress.findMany({
    where: page.after ? { AND: [search, page.after] } : search,
    // Only what the row below reads — never the wallet's encrypted config
    // beyond the `mode` the capability needs.
    select: {
      username: true,
      mode: true,
      redirect: true,
      remoteWalletId: true,
      isPrimary: true,
      aliasProtocols: true,
      silentPaymentAddress: true,
      bolt12Offer: true,
      createdAt: true,
      updatedAt: true,
      remoteWallet: { select: { name: true, status: true, config: true } },
      user: {
        select: {
          id: true,
          pubkey: true,
          nostrIdentities: {
            where: { isPrimary: true },
            select: { pubkey: true },
            take: 1
          }
        }
      }
    },
    orderBy: page.orderBy,
    take: page.take
  })
  // Cut the look-ahead row first: protocols are resolved per row.
  const { items: addresses, nextCursor } = limit
    ? keyset.cut(rows, limit)
    : { items: rows, nextCursor: null }

  const protocolContext = createAddressProtocolContext()
  const transformed = await Promise.all(
    addresses.map(async address => ({
      username: address.username,
      pubkey: address.user.pubkey,
      mode: address.mode,
      redirect: address.redirect,
      remoteWalletId: address.remoteWalletId,
      remoteWalletName: address.remoteWallet?.name ?? null,
      isPrimary: address.isPrimary,
      nwcMode: deriveEffectiveNwcMode(address),
      // Publishes BIP-353 DNS payment instructions (silent payment / BOLT12).
      bip353: !!(address.silentPaymentAddress || address.bolt12Offer),
      createdAt: address.createdAt.toISOString(),
      updatedAt: address.updatedAt.toISOString(),
      protocols: await resolveAddressProtocols(
        {
          mode: address.mode,
          redirect: address.redirect,
          aliasProtocols: address.aliasProtocols,
          routable: address.remoteWallet?.status === 'ACTIVE',
          user: address.user
        },
        protocolContext
      )
    }))
  )

  if (!limit) return NextResponse.json(transformed)

  return NextResponse.json({ items: transformed, nextCursor })
})

/**
 * POST /api/lightning-addresses
 *
 * Operator provisioning: create an address for SOMEBODY ELSE'S pubkey, gated
 * by ADDRESSES_WRITE (ADMIN or OPERATOR). The target account is created on
 * demand, so a pubkey that has never touched this instance can be handed a
 * reserved address.
 *
 * Deliberately skips `requireAddressRegistration`: that guard encodes the
 * *self-service* policy (the "User Registration" toggle and paid
 * registration), and the whole point of this endpoint is the operator acting
 * out-of-band — typically on an instance where self-service is switched off.
 *
 * The counterpart for a user creating their own address is
 * POST /api/wallet/addresses.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await checkRequestLimits(request, 'json')
  const auth = await authenticateWithPermission(
    request,
    Permission.ADDRESSES_WRITE
  )
  const { username, pubkey } = await validateBody(
    request,
    provisionLightningAddressSchema
  )

  // Resolve-or-create the target account, exactly as /api/admin/assign does
  // when it promotes a pubkey nobody has seen before.
  const account = await resolveAccountByPubkey(pubkey)
  const user = account ?? (await createNewUser(pubkey))

  const dto = await createLightningAddressForUser({
    userId: user.id,
    username,
    provisionedBy: auth.pubkey
  })

  // Echo the account's PRIMARY pubkey: provisioning against a secondary
  // identity still belongs to the one account, and the admin list above
  // reports `user.pubkey`, so the two stay consistent.
  return NextResponse.json(
    { ...dto, pubkey: account?.primaryPubkey ?? pubkey },
    { status: 201 }
  )
})
