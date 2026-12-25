import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  AuthenticationError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { authenticate, authHasPermission } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { Permission } from '@/lib/auth/permissions'
import { validateBody, validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import {
  walletAddressUsernameParam,
  updateWalletAddressSchema
} from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { toWalletAddressDto } from '@/lib/wallet/wallet-address-dto'
import {
  parseLightningAddress,
  resolveWalletRoute
} from '@/lib/wallet/resolve-payment-route'
import { Prisma, type RemoteWallet } from '@/lib/generated/prisma'
import {
  getPrimaryRemoteWalletForUser,
  lockWalletForBinding,
  syncPrimaryRemoteWalletFlag
} from '@/lib/wallet/primary-wallet'
import { getActiveProxyConfig, isProxyEnabled } from '@/lib/proxy/config'
import { revealableConnectionString } from '@/lib/remote-wallets/custody'
import { getListenerConfig } from '@/lib/listener-config'
import {
  assertNoForwardingCycle,
  forwardingGraphNodes
} from '@/lib/proxy/forwarding-graph'
import { getZapReceiptCapability } from '@/lib/nostr/zap-receipts'
import {
  isBolt12OffersActive,
  isSilentPaymentsActive,
  unpublishBip353
} from '@/lib/silent-payments'
import { keepAlive } from '@/lib/observability/report'
import { logger } from '@/lib/logger'
import {
  aliasProtocolsFromProbe,
  resolveAddressProtocols,
  type StoredAliasProtocols
} from '@/lib/wallet/address-protocols'
import { probeLightningAddressCapabilities } from '@/lib/lnurl-probe'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * RemoteWallets the address-detail picker can bind to. Excludes REVOKED
 * (manual soft-delete) and DEAD (archived disposable wallets) — neither can
 * be assigned to anything.
 */
function selectableWallets(userId: string): Promise<RemoteWallet[]> {
  return prisma.remoteWallet.findMany({
    where: { userId, status: { notIn: ['REVOKED', 'DEAD'] } },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }]
  })
}

/** Non-sensitive RemoteWallet summary for the detail picker / read-only view. */
function toWalletSummary(w: RemoteWallet) {
  return {
    id: w.id,
    name: w.name,
    type: w.type,
    status: w.status,
    isDefault: w.isDefault
  }
}

function sortWalletsWithPrimary(
  wallets: RemoteWallet[],
  primaryWallet: RemoteWallet | null
): RemoteWallet[] {
  return [...wallets].sort((a, b) => {
    if (a.id === primaryWallet?.id) return -1
    if (b.id === primaryWallet?.id) return 1
    return a.createdAt.getTime() - b.createdAt.getTime()
  })
}

function toWalletSummaryWithPrimary(
  w: RemoteWallet,
  primaryWallet: RemoteWallet | null
) {
  return {
    ...toWalletSummary(w),
    isDefault: w.id === primaryWallet?.id
  }
}

/**
 * GET /api/wallet/addresses/[username]
 *
 * Owner path: returns the address plus the caller's selectable RemoteWallets
 * (so the edit page can render a CUSTOM_NWC picker without a second round-trip)
 * and the resolved connection URI for the balance / transaction widgets.
 *
 * Admin path: a caller who holds ADDRESSES_READ but does NOT own the address
 * gets a read-only view of any user's address, so admins can inspect routing
 * config from a single page. The owner's wallet *secret*
 * (`effectiveConnectionString`) is withheld — only mode/config and the
 * non-sensitive wallet summaries are returned. `isOwner` tells the client
 * which mode it's in. Anyone without the permission gets the same 404 the
 * owner-only path returns, so a plain user can't probe which usernames exist.
 */
export const GET = withErrorHandling(
  async (
    request: Request,
    { params }: { params: Promise<{ username: string }> }
  ) => {
    // Device tokens see addresses only through ADDRESSES_READ, never as owner.
    const auth = await authenticate(request, { allowDeviceToken: true })
    const { username } = validateParams(
      await params,
      walletAddressUsernameParam
    )

    const address = await prisma.lightningAddress.findUnique({
      where: { username },
      include: {
        remoteWallet: true,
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
      }
    })
    if (!address) {
      throw new NotFoundError('Address not found')
    }

    const caller = await resolveAccountByPubkey(auth.pubkey)
    const isOwner =
      !auth.deviceToken && !!caller && caller.id === address.userId
    const [silentPaymentsEnabled, bolt12OffersEnabled] = await Promise.all([
      isSilentPaymentsActive(),
      isBolt12OffersActive()
    ])

    if (!isOwner) {
      // Scope-aware check (device tokens included) via the shared helper.
      // Same 404 as a genuine miss so non-admins can't enumerate usernames.
      if (!authHasPermission(auth, Permission.ADDRESSES_READ)) {
        throw new NotFoundError('Address not found')
      }

      const [primaryWallet, selectable, deferredProxyEnabled, protocols] =
        await Promise.all([
          getPrimaryRemoteWalletForUser(address.userId),
          selectableWallets(address.userId),
          isProxyEnabled(),
          resolveAddressProtocols({
            mode: address.mode,
            redirect: address.redirect,
            aliasProtocols: address.aliasProtocols,
            routable: address.remoteWallet?.status === 'ACTIVE',
            user: address.user
          })
        ])
      const wallets = sortWalletsWithPrimary(selectable, primaryWallet)

      return NextResponse.json({
        address: toWalletAddressDto(address, primaryWallet),
        wallets: wallets.map(w => toWalletSummaryWithPrimary(w, primaryWallet)),
        // The connection URI is the owner's wallet secret — never surfaced to
        // an admin viewing someone else's address.
        effectiveConnectionString: null,
        deferredProxyEnabled,
        protocols,
        silentPaymentsEnabled,
        bolt12OffersEnabled,
        isOwner: false,
        ownerPubkey: address.user.pubkey
      })
    }

    const [primaryWallet, selectable, deferredProxyEnabled, protocols] =
      await Promise.all([
        getPrimaryRemoteWalletForUser(caller.id),
        selectableWallets(caller.id),
        isProxyEnabled(),
        resolveAddressProtocols({
          mode: address.mode,
          redirect: address.redirect,
          aliasProtocols: address.aliasProtocols,
          routable: address.remoteWallet?.status === 'ACTIVE',
          user: address.user
        })
      ])
    const wallets = sortWalletsWithPrimary(selectable, primaryWallet)

    // Ship the already-resolved connection URI so the balance / transactions
    // widgets don't duplicate the server's resolution. Null for IDLE / ALIAS
    // / unconfigured — the UI renders an empty state in those cases. This is
    // the owner's own wallet secret, returned only to the owner.
    const route = resolveWalletRoute({
      mode: address.mode,
      redirect: address.redirect,
      remoteWallet: address.remoteWallet
    })
    // Withheld for a `backend`-custody wallet: its credentials never leave
    // the server.
    const effectiveConnectionString =
      route.kind === 'wallet'
        ? revealableConnectionString(
            address.remoteWallet,
            (route.config as { connectionString?: string } | null)
              ?.connectionString
          )
        : null

    return NextResponse.json({
      address: toWalletAddressDto(address, primaryWallet),
      wallets: wallets.map(w => toWalletSummaryWithPrimary(w, primaryWallet)),
      effectiveConnectionString,
      deferredProxyEnabled,
      protocols,
      silentPaymentsEnabled,
      bolt12OffersEnabled,
      isOwner: true,
      ownerPubkey: auth.pubkey
    })
  }
)

/**
 * PUT /api/wallet/addresses/[username]
 *
 * Updates the mode + mode-specific fields on a single address. Uses PUT
 * (not PATCH) because the shared `apiClient` only exposes get/post/put/del.
 *
 * Cross-field rules enforced here (not in Zod, so the schema stays a plain
 * shape compatible with `validateBody`):
 *   - ALIAS       → `redirect` must be present.
 *   - CUSTOM_NWC  → `remoteWalletId` must be present AND owned by caller.
 *   - IDLE → both fields are cleared (set NULL) regardless of
 *            what the client sent. Normalized
 *                          for primary addresses so primary wallet state
 *                          always comes from a CUSTOM_NWC binding.
 */
export const PUT = withErrorHandling(
  async (
    request: Request,
    { params }: { params: Promise<{ username: string }> }
  ) => {
    await checkRequestLimits(request, 'json')
    const { pubkey } = await authenticate(request)
    const { username } = validateParams(
      await params,
      walletAddressUsernameParam
    )
    const body = await validateBody(request, updateWalletAddressSchema)

    const user = await resolveAccountByPubkey(pubkey)
    if (!user) throw new AuthenticationError('User not found')

    const existing = await prisma.lightningAddress.findUnique({
      where: { username }
    })
    if (!existing || existing.userId !== user.id) {
      throw new NotFoundError('Address not found')
    }

    let mode = body.mode
    let redirect: string | null = null
    let remoteWalletId: string | null = null
    // Cleared for every non-ALIAS mode: a stale probe would describe a
    // destination this address no longer forwards to.
    let aliasProtocols: StoredAliasProtocols | null = null

    if (body.mode === 'ALIAS' || body.mode === 'PROXY_ALIAS') {
      if (!body.redirect) {
        throw new ValidationError(
          `redirect is required when mode is ${body.mode}`
        )
      }
      if (body.mode === 'PROXY_ALIAS') {
        const [proxy, listener] = await Promise.all([
          getActiveProxyConfig(),
          getListenerConfig()
        ])
        if (!proxy || !listener.enabled) {
          throw new ValidationError(
            'Deferred proxy mode requires an enabled listener and configured proxy wallet'
          )
        }
        // A malformed address used to skip the check entirely and get stored.
        if (!parseLightningAddress(body.redirect)) {
          throw new ValidationError(
            `Invalid Lightning Address: ${body.redirect}`
          )
        }
        // Forwarding to an address on this instance is supported; forwarding
        // into a ring that comes back here is not.
        await assertNoForwardingCycle(
          forwardingGraphNodes.address(username),
          body.redirect
        )
      }
      redirect = body.redirect
      // Probe here rather than trusting the client's pre-save preview: a direct
      // API call skips that dialog entirely, and the stored result is what the
      // address list reports without re-fetching every target.
      if (body.mode === 'ALIAS') {
        try {
          // Same budget as the preview: the probe mints an invoice on the
          // target.
          await rateLimit(request, RateLimitPresets.lnurlProbe)
          aliasProtocols = aliasProtocolsFromProbe(
            await probeLightningAddressCapabilities(body.redirect)
          )
        } catch {
          // A failed probe, or a spent probe budget, must not block saving a
          // valid alias; the address simply reports "unknown" until the next
          // save.
          aliasProtocols = null
        }
      }
    } else if (body.mode === 'CUSTOM_NWC') {
      if (!body.remoteWalletId) {
        throw new ValidationError(
          'remoteWalletId is required when mode is CUSTOM_NWC'
        )
      }
      const wallet = await prisma.remoteWallet.findUnique({
        where: { id: body.remoteWalletId }
      })
      if (
        !wallet ||
        wallet.userId !== user.id ||
        wallet.status === 'REVOKED' ||
        wallet.status === 'DEAD'
      ) {
        throw new ValidationError('Unknown wallet')
      }
      remoteWalletId = wallet.id
    }

    const updated = await prisma.$transaction(async tx => {
      if (remoteWalletId) await lockWalletForBinding(remoteWalletId, tx)
      const address = await tx.lightningAddress.update({
        where: { username },
        data: {
          mode,
          redirect,
          remoteWalletId,
          aliasProtocols: aliasProtocols
            ? (aliasProtocols as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull
        },
        include: { remoteWallet: true }
      })
      if (existing.isPrimary) {
        await syncPrimaryRemoteWalletFlag(user.id, tx)
      }
      return address
    })

    const defaultWallet = await getPrimaryRemoteWalletForUser(user.id)

    eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
    if (existing.isPrimary) {
      eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
    }

    logActivity.fireAndForget({
      category: 'ADDRESS',
      event: ActivityEvent.ADDRESS_UPDATED,
      message: `Address ${updated.username} settings updated (mode=${updated.mode})`,
      userId: user.id,
      metadata: {
        username: updated.username,
        previousMode: existing.mode,
        mode: updated.mode,
        remoteWalletId: updated.remoteWalletId ?? null
      }
    })

    // If the update bound a custom wallet to this address, emit a dedicated
    // NWC-category entry too — the admin panel filters by category, and the
    // "wallet assigned" action is useful to see under NWC, not only ADDRESS.
    if (
      body.mode === 'CUSTOM_NWC' &&
      updated.remoteWalletId &&
      updated.remoteWalletId !== existing.remoteWalletId
    ) {
      logActivity.fireAndForget({
        category: 'NWC',
        event: ActivityEvent.NWC_ASSIGNED_TO_ADDRESS,
        message: `Wallet assigned to ${updated.username}`,
        userId: user.id,
        metadata: {
          username: updated.username,
          remoteWalletId: updated.remoteWalletId
        }
      })
    }

    return NextResponse.json(toWalletAddressDto(updated, defaultWallet))
  }
)

/**
 * DELETE /api/wallet/addresses/[username]
 *
 * Permanently removes one of the caller's own addresses. Ownership is checked
 * the same way as GET/PUT — a non-owner (or unknown username) gets a 404 so we
 * don't reveal other users' addresses.
 *
 * If the deleted address was the user's primary and other addresses remain,
 * the oldest survivor is promoted to primary in the same transaction so the
 * account is never left with addresses but no primary. Deleting the row first
 * then promoting respects the partial-unique index (one primary per userId).
 */
export const DELETE = withErrorHandling(
  async (
    request: Request,
    { params }: { params: Promise<{ username: string }> }
  ) => {
    const { pubkey } = await authenticate(request)
    const { username } = validateParams(
      await params,
      walletAddressUsernameParam
    )

    const user = await resolveAccountByPubkey(pubkey)
    if (!user) throw new AuthenticationError('User not found')

    const existing = await prisma.lightningAddress.findUnique({
      where: { username }
    })
    if (!existing || existing.userId !== user.id) {
      throw new NotFoundError('Address not found')
    }

    const nextPrimary = existing.isPrimary
      ? await prisma.lightningAddress.findFirst({
          where: { userId: user.id, username: { not: username } },
          orderBy: { createdAt: 'asc' },
          select: { username: true }
        })
      : null

    await prisma.$transaction(async tx => {
      const fallbackWallet = existing.isPrimary
        ? await getPrimaryRemoteWalletForUser(user.id, tx)
        : null

      await tx.lightningAddress.delete({ where: { username } })

      if (nextPrimary) {
        await tx.lightningAddress.update({
          where: { username: nextPrimary.username },
          data: { isPrimary: true }
        })
      }

      if (existing.isPrimary) {
        await syncPrimaryRemoteWalletFlag(user.id, tx)
      }
    })

    // Best effort: a stale TXT record must never block the delete.
    if (existing.silentPaymentAddress || existing.bolt12Offer) {
      keepAlive(
        unpublishBip353(username).catch(err =>
          logger.warn({ err, username }, 'BIP-353 record cleanup failed')
        )
      )
    }

    eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
    if (existing.isPrimary) {
      eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
    }

    logActivity.fireAndForget({
      category: 'ADDRESS',
      event: ActivityEvent.ADDRESS_DELETED,
      message: `Lightning address deleted: ${username}`,
      userId: user.id,
      metadata: {
        username,
        wasPrimary: existing.isPrimary,
        promotedPrimary: nextPrimary?.username ?? null
      }
    })

    return NextResponse.json({ success: true, username })
  }
)
