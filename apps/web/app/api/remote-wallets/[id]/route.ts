import { NextResponse } from 'next/server'
import type { RemoteWalletStatus } from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import { authenticate } from '@/lib/auth/unified-auth'
import { requireUserId } from '@/lib/auth/account'
import {
  loadOwnedRemoteWallet,
  loadViewableRemoteWallet
} from '@/lib/remote-wallets/owned'
import { toRemoteWalletDto } from '@/lib/remote-wallets/dto'
import {
  announceRemoval,
  assertBalanceConfirmed,
  assertNoOpenPayments,
  moveBindingsToPrimary,
  type WalletMove
} from '@/lib/remote-wallets/remove'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { idParam, updateRemoteWalletSchema } from '@/lib/validation/schemas'
import { validateBody, validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { eventBus } from '@/lib/events/event-bus'
import {
  bindPrimaryAddressToWallet,
  clearPrimaryWalletLinkToWallet,
  isArchived
} from '@/lib/wallet/primary-wallet'
import { getZapReceiptCapability } from '@/lib/nostr/zap-receipts'

import { reviewOpenPayments } from './open-payments'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * `GET /api/remote-wallets/[id]` — fetch a single wallet by id. Readable by
 * the owner, or by an admin holding REMOTE_WALLETS_READ (`isOwner: false`).
 * `config` is intentionally omitted from the response; the connection URI is
 * a secret and is never served to a non-owner at all.
 */
export const GET = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = validateParams(await params, idParam)
    const { wallet, isOwner } = await loadViewableRemoteWallet(id, request)
    const owner = isOwner
      ? null
      : await prisma.user.findUnique({
          where: { id: wallet.userId },
          select: { pubkey: true }
        })

    const receiveCapabilities = await getZapReceiptCapability()
    return NextResponse.json({
      ...toRemoteWalletDto(wallet),
      receiveCapabilities,
      // Drives view-only mode in the UI. An admin looking at somebody else's
      // wallet gets the same payload minus every affordance that spends.
      isOwner,
      ownerPubkey: owner?.pubkey ?? null
    })
  }
)

/**
 * `PATCH /api/remote-wallets/[id]` — rename, bind as primary, or change status.
 *
 *  - Renaming hits the `(userId, name)` unique index → 409 on collision.
 *  - Setting `isDefault: true` is a compatibility shortcut that binds the
 *    account primary Lightning Address to this wallet, then synchronizes the
 *    display flag from that address link.
 *  - Setting `isDefault: false` is rejected; the flag is no longer an
 *    independently writable source of truth.
 *  - Status is a simple enum write — we deliberately don't enforce
 *    "REVOKED is terminal" at the API layer; the UI is the right place to
 *    hide that affordance, and tests/admins benefit from the freedom.
 *  - Setting REVOKED or DEAD retires the wallet, so it is refused under the
 *    same conditions as DELETE: a payment with no final result, a forward that
 *    is not finished, or a balance the caller has not confirmed. Its cards and
 *    addresses move the same way.
 */
export const PATCH = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    await checkRequestLimits(request, 'json')

    const userId = await requireUserId(request)

    const { id } = validateParams(await params, idParam)
    const body = await validateBody(request, updateRemoteWalletSchema)

    // Ownership check up front so a 404 fires before any writes.
    const wallet = await loadOwnedRemoteWallet(id, userId)
    if (body.isDefault === false) {
      throw new ValidationError(
        'RemoteWallet.isDefault is derived from the primary lightning address'
      )
    }
    // Restoring (`status: 'ACTIVE'`) may rebind the primary in the same call.
    const assertUsableAsPrimary = (status: RemoteWalletStatus) => {
      if (body.isDefault === true && isArchived(status)) {
        throw new ValidationError(
          'Cannot use an archived wallet for the primary address'
        )
      }
    }
    assertUsableAsPrimary(body.status ?? wallet.status)

    const retires =
      (body.status === 'REVOKED' || body.status === 'DEAD') &&
      body.status !== wallet.status
    if (retires) {
      const unchecked = await reviewOpenPayments(id)
      await assertNoOpenPayments(id, request, { unchecked })
      await assertBalanceConfirmed(wallet, request)
    }

    let move: WalletMove | undefined
    try {
      const updated = await prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))
        `
        if (body.isDefault === true) {
          const primaryAddress = await tx.lightningAddress.findFirst({
            where: { userId, isPrimary: true },
            select: { username: true }
          })
          if (!primaryAddress) {
            throw new ValidationError('Set a primary lightning address first')
          }
        }

        const updatedWallet = await tx.remoteWallet.update({
          where: { id },
          data: {
            name: body.name,
            status: body.status,
            // Restoring a wallet clears the death record: the archived-wallets
            // UI keys off `diedAt`, and a stale `diedReason` would keep
            // describing a wallet that works again. An ACTIVE wallet never
            // carries one. The listener gives the row a fresh idle window when
            // it reappears as ACTIVE (its `remote_wallet_changed` reconcile).
            ...(body.status === 'ACTIVE'
              ? { diedAt: null, diedReason: null }
              : {})
          }
        })

        if (body.status && body.status !== 'ACTIVE') {
          await tx.remoteWalletReceiveAction.updateMany({
            where: { remoteWalletId: id },
            data: { enabled: false, pausedAt: new Date() }
          })
        }

        if (body.isDefault === true) {
          // It may have been removed since the check above.
          assertUsableAsPrimary(updatedWallet.status)
          await bindPrimaryAddressToWallet(userId, id, tx)
          return tx.remoteWallet.findUniqueOrThrow({ where: { id } })
        }

        if (body.status === 'REVOKED' || body.status === 'DEAD') {
          if (retires) {
            move = await moveBindingsToPrimary(userId, id, request, tx)
            // Last, so a payment that started meanwhile undoes all of it.
            await assertNoOpenPayments(id, request, { client: tx })
          } else {
            await clearPrimaryWalletLinkToWallet(userId, id, tx)
          }
          return tx.remoteWallet.findUniqueOrThrow({ where: { id } })
        }

        return updatedWallet
      })

      // Status/name flips change what the listener dashboard shows — nudge
      // it to refetch (the listener reconciles via the Postgres trigger).
      eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
      if (body.status && body.status !== 'ACTIVE') {
        eventBus.emit({
          type: 'remote-wallet-forwarding:updated',
          timestamp: Date.now()
        })
      }
      if (
        body.isDefault === true ||
        body.status === 'REVOKED' ||
        body.status === 'DEAD'
      ) {
        eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
        eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
      }
      if (move) announceRemoval(wallet, move)

      return NextResponse.json(toRemoteWalletDto(updated))
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: string }).code === 'P2002'
      ) {
        throw new ConflictError('A wallet with that name already exists')
      }
      throw err
    }
  }
)

/**
 * `DELETE /api/remote-wallets/[id]` — by default a **soft delete** that flips
 * status to `REVOKED` and keeps the row for audit.
 *
 * `?permanent=true` performs a **hard delete** — used to clear an archived
 * (DEAD) or otherwise retired wallet out of the list for good. It's refused
 * for ACTIVE wallets so we never drop a live wallet without first retiring it.
 *
 * Either way, if this wallet backs the primary Lightning Address, that address
 * is moved to IDLE and the synchronized display flag is cleared. The owner's
 * other addresses and cards on it move to their primary wallet, or are left
 * without one when there is no usable primary (`moveBindingsToPrimary`).
 *
 * Either way it is refused with a 409 while a payment out of the wallet has no
 * final result or an automatic forward is not finished, and while the wallet
 * holds sats or does not answer. The latter goes through when
 * `x-confirm-balance` repeats `details.balanceSats`, or `unknown` when that is
 * null. The wallet is asked about its payments first; when all that is left is
 * over 30 days old, `x-confirm-unresolved` repeats `details.unresolved`.
 */
export const DELETE = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const userId = await requireUserId(request)

    const { id } = validateParams(await params, idParam)
    const wallet = await loadOwnedRemoteWallet(id, userId)

    const permanent =
      new URL(request.url).searchParams.get('permanent') === 'true'

    // A revoked wallet was already confirmed; only dropping its row for good,
    // credentials included, asks again.
    const confirmRemoval = async () => {
      const unchecked = await reviewOpenPayments(id)
      await assertNoOpenPayments(id, request, { unchecked })
      if (permanent || wallet.status !== 'REVOKED') {
        await assertBalanceConfirmed(wallet, request)
      }
    }

    if (permanent) {
      if (wallet.status === 'ACTIVE') {
        throw new ValidationError(
          'Disable or delete the wallet before removing it permanently'
        )
      }
      const unresolvedForwarding =
        await prisma.remoteWalletForwardReceipt.findFirst({
          where: {
            walletId: id
          },
          select: { id: true }
        })
      if (unresolvedForwarding) {
        throw new ConflictError(
          'This wallet has forwarding audit records and cannot be permanently removed'
        )
      }
      await confirmRemoval()
      const move = await prisma.$transaction(async tx => {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))
        `
        const moved = await moveBindingsToPrimary(userId, id, request, tx)
        await assertNoOpenPayments(id, request, { client: tx })
        await tx.remoteWallet.delete({ where: { id } })
        return moved
      })
      announceRemoval(wallet, move)
      eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
      eventBus.emit({
        type: 'remote-wallet-forwarding:updated',
        timestamp: Date.now()
      })
      eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
      eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
      return new NextResponse(null, { status: 204 })
    }

    await confirmRemoval()
    const move = await prisma.$transaction(async tx => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))
      `
      await tx.remoteWallet.update({
        where: { id },
        data: { status: 'REVOKED', isDefault: false }
      })
      await tx.remoteWalletReceiveAction.updateMany({
        where: { remoteWalletId: id },
        data: { enabled: false, pausedAt: new Date() }
      })
      const moved = await moveBindingsToPrimary(userId, id, request, tx)
      await assertNoOpenPayments(id, request, { client: tx })
      return moved
    })
    announceRemoval(wallet, move)

    eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
    eventBus.emit({
      type: 'remote-wallet-forwarding:updated',
      timestamp: Date.now()
    })
    eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
    eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
    return new NextResponse(null, { status: 204 })
  }
)
