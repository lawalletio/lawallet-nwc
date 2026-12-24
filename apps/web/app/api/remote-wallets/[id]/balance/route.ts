import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireUserId } from '@/lib/auth/account'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { idParam } from '@/lib/validation/schemas'
import { validateParams } from '@/lib/validation/middleware'
import { DriverError } from '@/lib/wallet/drivers'
import { readWalletBalance } from '@/lib/wallet/last-balance'
import { relayRefusal } from '@/lib/wallet/relay-guard'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * `GET /api/remote-wallets/[id]/balance` — live spendable balance for one
 * of the caller's wallets, read through the wallet's driver.
 *
 * Split out from the list endpoint deliberately: `getBalance` is a relay
 * round-trip (≈1s for NWC), so fetching it per-row lets the UI render the
 * table immediately and fill balances in asynchronously, each with its own
 * loading state — rather than blocking the whole list on N sequential
 * round-trips.
 *
 * Ownership-scoped: 404 (not 403) when the wallet belongs to someone else,
 * so IDs can't be enumerated. A REVOKED wallet has no live balance — we
 * 404 it rather than dial a dead connection. A DEAD (archived) wallet IS
 * dialed: archival can be wrong, and the restore flow needs to know whether
 * the wallet still holds funds. An unreachable wallet reports
 * `balanceSats: 0, reachable: false` — nothing is spendable right now.
 * When this server refused the wallet's relays, `reason: 'relay_refused'` says
 * so: the wallet may be fine, and only the operator or a new connection string
 * changes it. `relay_unresolved` is a relay name with no address: a DNS problem
 * that passes, a name only this machine knows, or a relay that is gone.
 * Every successful read is remembered as the wallet's last balance, which
 * protects it from automatic archival.
 */
export const GET = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const userId = await requireUserId(request)

    const { id } = validateParams(await params, idParam)

    const wallet = await prisma.remoteWallet.findUnique({ where: { id } })
    if (!wallet || wallet.userId !== userId || wallet.status === 'REVOKED') {
      throw new NotFoundError('Wallet not found')
    }

    try {
      const balanceSats = await readWalletBalance(wallet)
      return NextResponse.json({ balanceSats, reachable: true })
    } catch (err) {
      // The wallet exists but its backing connection is unreachable (relay
      // down, wallet silent, revoked NWC grant, corrupt config): nothing is
      // spendable through it right now, so report 0.
      if (err instanceof DriverError) {
        const refusal = relayRefusal(err)?.reason
        return NextResponse.json({
          balanceSats: 0,
          reachable: false,
          ...(refusal === 'private' || refusal === 'too_many'
            ? { reason: 'relay_refused' }
            : refusal === 'unresolved'
              ? { reason: 'relay_unresolved' }
              : {})
        })
      }
      throw err
    }
  }
)
